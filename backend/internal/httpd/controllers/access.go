package controllers

import (
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
)

// AccessController serves who the caller is, the action catalog, and the agent
// tokens of this machine. Token routes answer only on the loopback listener.
type AccessController struct {
	Registry *access.Registry
	Check    http.HandlerFunc
	// Refuses reports that this caller is refused every request of an action.
	Refuses func(*http.Request, access.Action) (bool, error)
}

// Register mounts the access routes.
func (c *AccessController) Register(r chi.Router) {
	r.Get("/access/whoami", c.whoami)
	r.Get("/access/actions", c.listActions)
	r.Get("/access/actions/{actionId}", c.getAction)
	if c.Check != nil {
		r.Post("/access/check", c.Check)
	}
	r.Get("/access/tokens", c.listTokens)
	r.Post("/access/tokens", c.createToken)
	r.Delete("/access/tokens/{tokenId}", c.revokeToken)
}

func grantResponse(grant access.Grant, now time.Time) AccessGrantResponse {
	out := AccessGrantResponse{Level: grant.Level, Projects: grant.Projects}
	if !grant.ExpiresAt.IsZero() {
		expiresAt := grant.ExpiresAt
		out.ExpiresAt, out.Ended = &expiresAt, !now.Before(expiresAt)
	}
	return out
}

// relayed marks text that an agent token sent as relayed through that token, in
// the "[via <name>]" form the app draws under the tool's name. The second
// result reports whether the caller is a token.
func relayed(r *http.Request, text string) (string, bool) {
	who := access.CallerFrom(r.Context())
	if who.Kind != access.CallerToken {
		return text, false
	}
	if strings.TrimSpace(text) == "" {
		return text, true
	}
	name := []rune(strings.Map(func(c rune) rune {
		if c == ']' || c == '#' {
			return '-'
		}
		return c
	}, who.Name))
	tag := ""
	if match := domain.RelayHeader.FindStringSubmatch(text); match != nil {
		tag, text = match[1], text[len(match[0]):]
	}
	return "[via " + string(name[:min(len(name), 60)]) + tag + "] " + text, true
}

func senderName(r *http.Request, claimed, sessionID string) string {
	if sessionID != "" {
		return ""
	}
	if who := access.CallerFrom(r.Context()); who.Kind == access.CallerToken {
		claimed = who.Name
	}
	name := []rune(strings.Join(strings.Fields(domain.SanitizeControlChars(claimed)), " "))
	return string(name[:min(len(name), 60)])
}

func senderHost(r *http.Request, claimed *MessageSenderHost, sessionID string) domain.SenderHost {
	if claimed == nil || sessionID != "" || access.CallerFrom(r.Context()).Kind == access.CallerToken {
		return domain.SenderHost{}
	}
	clean := func(value string) string {
		id := []rune(strings.TrimSpace(domain.SanitizeControlChars(value)))
		return string(id[:min(len(id), 128)])
	}
	out := domain.SenderHost{HostID: clean(claimed.HostID), SessionID: clean(claimed.SessionID), ProjectID: clean(claimed.ProjectID)}
	if out.HostID == "" || out.SessionID == "" {
		return domain.SenderHost{}
	}
	return out
}

func pathValue(r *http.Request, name string) string {
	value := chi.URLParam(r, name)
	if r.URL.RawPath == "" {
		return value
	}
	if unescaped, err := url.PathUnescape(value); err == nil {
		return unescaped
	}
	return value
}

func (c *AccessController) whoami(w http.ResponseWriter, r *http.Request) {
	who := access.CallerFrom(r.Context())
	out := WhoamiResponse{Kind: who.Kind, ID: who.ID, Name: who.Name}
	if who.Grant != nil {
		grant := grantResponse(*who.Grant, time.Now())
		out.Grant = &grant
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *AccessController) actionResponse(r *http.Request, action access.Action) (AccessActionResponse, error) {
	who := access.CallerFrom(r.Context())
	out := AccessActionResponse{ID: action.ID, Level: action.Level, Method: action.Method, Path: action.Path, Allowed: true}
	if who.Grant != nil {
		refusal := who.Grant.Check(action, "", false)
		out.Allowed = refusal == nil || refusal.Reason == access.ReasonProject && action.Project != access.ProjectAll
	}
	if out.Allowed && c.Refuses != nil {
		refused, err := c.Refuses(r, action)
		if err != nil {
			return out, err
		}
		out.Allowed = !refused
	}
	if operation := apispec.Default().Operation(action.Method, action.Path); operation != nil {
		out.Summary, _ = operation["summary"].(string)
	}
	return out, nil
}

func (c *AccessController) listActions(w http.ResponseWriter, r *http.Request) {
	catalog := access.Catalog()
	out := ListAccessActionsResponse{Actions: make([]AccessActionResponse, 0, len(catalog))}
	for _, action := range catalog {
		response, err := c.actionResponse(r, action)
		if err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		out.Actions = append(out.Actions, response)
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *AccessController) getAction(w http.ResponseWriter, r *http.Request) {
	id := pathValue(r, "actionId")
	action, ok := access.ActionByID(id)
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "ACTION_NOT_FOUND", "The action catalog has no "+id, nil)
		return
	}
	response, err := c.actionResponse(r, action)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	detail := AccessActionDetailResponse{AccessActionResponse: response, Parameters: []map[string]any{}}
	spec := apispec.Default()
	if operation := spec.Operation(action.Method, action.Path); operation != nil {
		parameters, _ := spec.Inline(operation["parameters"]).([]any)
		for _, parameter := range parameters {
			if fields, ok := parameter.(map[string]any); ok && fields["in"] != "header" {
				detail.Parameters = append(detail.Parameters, fields)
			}
		}
		if body, ok := operation["requestBody"].(map[string]any); ok {
			content, _ := body["content"].(map[string]any)
			media, _ := content["application/json"].(map[string]any)
			detail.Body, _ = spec.Inline(media["schema"]).(map[string]any)
		}
	}
	envelope.WriteJSON(w, http.StatusOK, AccessActionEnvelope{Action: detail})
}

func tokenResponse(token access.Token, now time.Time) AccessTokenResponse {
	out := AccessTokenResponse{ID: token.ID, Name: token.Name, Grant: grantResponse(token.Grant, now), CreatedAt: token.CreatedAt}
	if !token.LastUsedAt.IsZero() {
		lastUsedAt := token.LastUsedAt
		out.LastUsedAt = &lastUsedAt
	}
	return out
}

func (c *AccessController) tokensUnavailable(w http.ResponseWriter, r *http.Request, method, path string) bool {
	if requestscope.IsLAN(r.Context()) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "ROUTE_NOT_FOUND", "route not found", nil)
		return true
	}
	if c.Registry == nil {
		apispec.NotImplemented(w, r, method, path)
		return true
	}
	return false
}

func (c *AccessController) listTokens(w http.ResponseWriter, r *http.Request) {
	if c.tokensUnavailable(w, r, http.MethodGet, "/api/v1/access/tokens") {
		return
	}
	if err := c.Registry.Unreadable(); err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal_error", "AGENT_TOKENS_UNREADABLE", err.Error(), nil)
		return
	}
	now := time.Now()
	tokens := c.Registry.List()
	out := ListAccessTokensResponse{Tokens: make([]AccessTokenResponse, 0, len(tokens))}
	for _, token := range tokens {
		out.Tokens = append(out.Tokens, tokenResponse(token, now))
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *AccessController) createToken(w http.ResponseWriter, r *http.Request) {
	if c.tokensUnavailable(w, r, http.MethodPost, "/api/v1/access/tokens") {
		return
	}
	var req CreateAccessTokenRequest
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := decodeJSONStrict(r, &req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid agent token request", nil)
		return
	}
	var expiresAt time.Time
	if req.ExpiresAt != nil {
		expiresAt = *req.ExpiresAt
	}
	now := time.Now()
	grant, err := access.NewGrant(req.Level, req.Projects, expiresAt)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "AGENT_TOKEN_INVALID_GRANT", err.Error(), nil)
		return
	}
	token, secret, err := c.Registry.Create(req.Name, grant, now)
	if errors.Is(err, access.ErrNotSaved) {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal_error", "AGENT_TOKEN_NOT_SAVED", err.Error(), nil)
		return
	}
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "AGENT_TOKEN_NOT_CREATED", err.Error(), nil)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	envelope.WriteJSON(w, http.StatusCreated, CreateAccessTokenResponse{Token: tokenResponse(token, now), Secret: secret})
}

func (c *AccessController) revokeToken(w http.ResponseWriter, r *http.Request) {
	if c.tokensUnavailable(w, r, http.MethodDelete, "/api/v1/access/tokens/{tokenId}") {
		return
	}
	id := pathValue(r, "tokenId")
	_, found, err := c.Registry.Revoke(id)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal_error", "AGENT_TOKEN_NOT_REVOKED", "The agent token could not be revoked", nil)
		return
	}
	if !found {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "AGENT_TOKEN_NOT_FOUND", "No agent token with that id or name", nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
