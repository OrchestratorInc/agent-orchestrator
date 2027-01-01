package httpd

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
)

const maxGatedBodyBytes = 16 << 20

var grantOpenRoutes = map[string]bool{
	"GET /healthz":                             true,
	"GET /readyz":                              true,
	"POST /internal/telemetry/cli-invoked":     true,
	"POST /internal/telemetry/cli-usage-error": true,
	"POST /internal/telemetry/mcp-tool-called": true,
	"GET /api/v1/access/whoami":                true,
	"GET /api/v1/access/actions":               true,
	"GET /api/v1/access/actions/{actionId}":    true,
	"POST /api/v1/access/check":                true,
}

func routePath(r *http.Request) string {
	if r.URL.RawPath != "" {
		return r.URL.RawPath
	}
	return r.URL.Path
}

type accessGate struct {
	registry       *access.Registry
	routes         chi.Routes
	sessionProject func(ctx context.Context, sessionID string) (string, bool)
	now            func() time.Time
	// callerRules are the refusals that depend on who asks rather than on a grant.
	callerRules []func(*http.Request) error
}

func newAccessGate(registry *access.Registry, routes chi.Routes, sessions controllers.SessionService) *accessGate {
	return &accessGate{
		registry: registry,
		routes:   routes,
		now:      time.Now,
		sessionProject: func(ctx context.Context, sessionID string) (string, bool) {
			if sessions == nil {
				return "", false
			}
			session, err := sessions.Get(ctx, domain.SessionID(sessionID))
			if err != nil {
				return "", false
			}
			return string(session.ProjectID), true
		},
	}
}

func (g *accessGate) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		who, ok := g.resolve(w, r)
		if !ok {
			return
		}
		r = r.WithContext(access.WithCaller(r.Context(), who))
		if who.Grant == nil {
			next.ServeHTTP(w, r)
			return
		}
		if isPreviewHost(r.Host) {
			writeGrantRefused(w, r, &access.Refusal{Reason: access.ReasonCatalog,
				Message: "a caller with a grant cannot reach a preview or artifact origin: it serves a session's files by host, whatever the path"})
			return
		}
		rctx := chi.NewRouteContext()
		if !g.routes.Match(rctx, r.Method, routePath(r)) {
			notFoundJSON(w, r)
			return
		}
		pattern := rctx.RoutePattern()
		if grantOpenRoutes[r.Method+" "+pattern] {
			next.ServeHTTP(w, r)
			return
		}
		action, found := access.ActionForRoute(r.Method, pattern)
		if !found {
			writeGrantRefused(w, r, catalogRefusal(r.Method, pattern))
			return
		}
		// Only scoped spawns need the manifest to resolve the target project.
		// Reject an insufficient grant before reading even that bounded part.
		if len(who.Grant.Projects) > 0 && (pattern == "/api/v1/sessions" || pattern == "/api/v1/cloud-spawns") && isFileCommand(r) {
			if refusal := who.Grant.Check(action, "", false); refusal != nil && refusal.Reason == access.ReasonLevel {
				writeGrantRefused(w, r, refusal)
				return
			}
			decoded, finish := openFileCommand(w, r)
			defer finish()
			if decoded == nil {
				return
			}
			r = decoded
		}
		project, known, err := g.targetProject(r, rctx, action, who.Grant)
		if err != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "GRANT_TARGET_UNREADABLE", err.Error(), nil)
			return
		}
		if refusal := who.Grant.Check(action, project, known); refusal != nil {
			writeGrantRefused(w, r, refusal)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func catalogRefusal(method, pattern string) *access.Refusal {
	return &access.Refusal{Reason: access.ReasonCatalog,
		Message: fmt.Sprintf("the action catalog has no entry for %s %s; a caller with a grant can run only catalog actions", method, pattern)}
}

func (g *accessGate) check(w http.ResponseWriter, r *http.Request) {
	var in controllers.AccessCheckRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxGatedBodyBytes)).Decode(&in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid access check request", nil)
		return
	}
	method := strings.ToUpper(strings.TrimSpace(in.Method))
	var body []byte
	if in.Body != nil {
		body, _ = json.Marshal(in.Body)
	}
	probe, err := http.NewRequestWithContext(r.Context(), method, in.Path, bytes.NewReader(body))
	if err != nil || method == "" || !strings.HasPrefix(in.Path, "/") {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_CHECK", "An access check needs a method and a path that starts with /", nil)
		return
	}
	rctx := chi.NewRouteContext()
	remoteBlocked := requestscope.IsLAN(r.Context()) && (isLANControlBlockedPath(probe.URL.Path) || isLANControlBlockedRequest(method, probe.URL.Path))
	if remoteBlocked || !g.routes.Match(rctx, method, routePath(probe)) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "CHECK_ROUTE_NOT_FOUND", method+" "+probe.URL.Path+" has no handler", nil)
		return
	}
	pattern := rctx.RoutePattern()
	grant := access.CallerFrom(r.Context()).Grant
	out := controllers.AccessCheckResponse{Allowed: true}
	var refusal *access.Refusal
	if grant != nil {
		out.Grant = grant.Level
	}
	if action, found := access.ActionForRoute(method, pattern); found {
		out.Action, out.Level = action.ID, action.Level
		session, project, known, err := g.target(probe, rctx, action)
		limited := grant != nil && len(grant.Projects) > 0
		if err != nil && limited {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "GRANT_TARGET_UNREADABLE", err.Error(), nil)
			return
		}
		if grant != nil {
			refusal = grant.Check(action, project, known)
		}
		if limited && !slices.Contains(grant.Projects, project) {
			project = ""
		}
		if session != "" || project != "" {
			out.Target = &controllers.AccessCheckTarget{Session: session, Project: project}
		}
	} else if grant != nil && !grantOpenRoutes[method+" "+pattern] {
		refusal = catalogRefusal(method, pattern)
	}
	if refusal != nil {
		out.Allowed, out.Reason, out.Code, out.Message = false, refusal.Reason, grantRefusedCode, refusal.Message
		envelope.WriteJSON(w, http.StatusOK, out)
		return
	}
	refused, err := g.callerRefusal(r, probe, rctx)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if refused != nil {
		out.Allowed, out.Reason, out.Code, out.Message = false, access.ReasonCaller, refused.Code, refused.Message
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

// callerRefusal asks every caller rule about probe, a request that will not run, on behalf of r's caller.
func (g *accessGate) callerRefusal(r, probe *http.Request, rctx *chi.Context) (*apierr.Error, error) {
	probe = probe.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
	probe.Header = r.Header.Clone()
	for _, rule := range g.callerRules {
		body, err := probe.GetBody()
		if err != nil {
			return nil, err
		}
		probe.Body = body
		err = rule(probe)
		var typed *apierr.Error
		switch {
		case err == nil:
		case !errors.As(err, &typed):
			return nil, err
		case typed.Kind == apierr.KindForbidden:
			return typed, nil
		case typed.Kind != apierr.KindNotFound && typed.Kind != apierr.KindInvalid:
			return nil, err
		}
	}
	return nil, nil
}

// mostAllowedBody is the input a caller rule is least likely to refuse: a worker may start only a subagent.
const mostAllowedBody = `{"kind":"subagent"}`

// refusesAction reports whether the caller is refused every request of a catalog action, whatever its target or input.
func (g *accessGate) refusesAction(r *http.Request, action access.Action) (bool, error) {
	probe, err := http.NewRequestWithContext(r.Context(), action.Method, action.Path, strings.NewReader(mostAllowedBody))
	if err != nil {
		return false, err
	}
	rctx := chi.NewRouteContext()
	if !g.routes.Match(rctx, action.Method, routePath(probe)) {
		return false, nil
	}
	refused, err := g.callerRefusal(r, probe, rctx)
	return refused != nil, err
}

const grantRefusedCode = "GRANT_REFUSED"

func writeGrantRefused(w http.ResponseWriter, r *http.Request, refusal *access.Refusal) {
	details := map[string]any{"reason": refusal.Reason}
	if refusal.Action != "" {
		details["action"] = refusal.Action
	}
	if refusal.Level != "" {
		details["level"] = refusal.Level
	}
	envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", grantRefusedCode, refusal.Message, details)
}

func tokenCaller(token access.Token) access.Caller {
	grant := token.Grant
	return access.Caller{Kind: access.CallerToken, ID: token.ID, Name: token.Name, Grant: &grant}
}

func (g *accessGate) resolve(w http.ResponseWriter, r *http.Request) (access.Caller, bool) {
	now := g.now()
	credential := requestscope.CredentialFrom(r.Context())
	if credential.Kind == requestscope.CredentialAgent {
		token, ok := g.registry.Get(credential.TokenID)
		if !ok || !token.Active(now) {
			writeAgentTokenInvalid(w, r)
			return access.Caller{}, false
		}
		return tokenCaller(token), true
	}
	if !requestscope.IsLAN(r.Context()) {
		if secret := agentBearer(r); strings.HasPrefix(secret, access.TokenPrefix) {
			token, ok := g.registry.Match(secret, now)
			if !ok {
				writeAgentTokenInvalid(w, r)
				return access.Caller{}, false
			}
			g.registry.Touch(token.ID, now)
			return tokenCaller(token), true
		}
	}
	if sessionID := caller.From(r.Context()); sessionID != "" {
		return access.Caller{Kind: access.CallerSession, ID: sessionID}, true
	}
	if credential.Kind != "" {
		return access.Caller{Kind: access.CallerDevice, ID: credential.DeviceID, Name: string(credential.Kind)}, true
	}
	return access.Caller{Kind: access.CallerUser}, true
}

func telemetryCaller(ctx context.Context, claimedActor string) (kind, actorType string) {
	switch access.CallerFrom(ctx).Kind {
	case access.CallerSession:
		return "session", "agent"
	case access.CallerToken:
		return "token", "agent"
	}
	return "none", claimedActor
}

func agentBearer(r *http.Request) string {
	scheme, value, _ := strings.Cut(strings.TrimSpace(r.Header.Get("Authorization")), " ")
	if !strings.EqualFold(scheme, "Bearer") {
		return ""
	}
	return strings.TrimSpace(value)
}

func writeAgentTokenInvalid(w http.ResponseWriter, r *http.Request) {
	envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "AGENT_TOKEN_INVALID",
		"this agent token is unknown, revoked or expired on this machine", nil)
}

func (g *accessGate) targetProject(r *http.Request, rctx *chi.Context, action access.Action, grant *access.Grant) (project string, known bool, err error) {
	if len(grant.Projects) == 0 {
		return "", false, nil
	}
	_, project, known, err = g.target(r, rctx, action)
	return project, known, err
}

func (g *accessGate) target(r *http.Request, rctx *chi.Context, action access.Action) (session, project string, known bool, err error) {
	param := func() string {
		value := rctx.URLParam(action.Key)
		if r.URL.RawPath == "" {
			return value
		}
		if unescaped, err := url.PathUnescape(value); err == nil {
			return unescaped
		}
		return value
	}
	fromSession := func(sessionID string) (string, string, bool, error) {
		project, _ := g.sessionProject(r.Context(), sessionID)
		return sessionID, project, true, nil
	}
	switch action.Project {
	case access.ProjectParam:
		return "", param(), true, nil
	case access.ProjectSession:
		return fromSession(param())
	case access.ProjectQuery:
		value := r.URL.Query().Get(action.Key)
		return "", value, value != "", nil
	case access.ProjectBody, access.ProjectBodySession:
		value, err := bodyField(r, action.Key)
		if err != nil || value == "" {
			return "", "", false, err
		}
		if action.Project == access.ProjectBodySession {
			return fromSession(value)
		}
		return "", value, true, nil
	case access.ProjectNone, access.ProjectAll:
	}
	return "", "", false, nil
}

func bodyField(r *http.Request, key string) (string, error) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxGatedBodyBytes+1))
	if err != nil {
		return "", errors.Errorf("read the request body: %w", err)
	}
	if len(raw) > maxGatedBodyBytes {
		return "", errors.Errorf("the request body is over %d MiB, the limit for a caller with a grant", maxGatedBodyBytes>>20)
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	var fields map[string]json.RawMessage
	if err := json.NewDecoder(bytes.NewReader(raw)).Decode(&fields); err != nil {
		return "", errors.Errorf("the request body is not a JSON object: %w", err)
	}
	for name := range fields {
		if name != key && strings.EqualFold(name, key) {
			return "", errors.Errorf("the request body has %q; write it as %q", name, key)
		}
	}
	var value string
	_ = json.Unmarshal(fields[key], &value)
	return value, nil
}
