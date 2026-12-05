// Package cloudapi is a small client for the AO Cloud API
// (contracts/cloud/openapi.yaml). It covers only the operations the `ao cloud`
// commands use; Operations lists them so a contract test can check that each
// one still exists.
package cloudapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Operation is one contract operation the client calls.
type Operation struct {
	ID     string
	Method string
	Path   string
}

// Operations are the contract operations this client calls, by operationId.
var Operations = []Operation{
	{"getCurrentAccount", http.MethodGet, "/api/cloud/v1/me"},
	{"listSessions", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/sessions"},
	{"getSession", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}"},
	{"deleteSession", http.MethodDelete, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}"},
	{"sendMessage", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}/messages"},
	{"createStandaloneAgent", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/standalone-agents"},

	// CLI sign-in (exchangeCliToken trades a WorkOS token for AO's own).
	{"exchangeCliToken", http.MethodPost, "/api/cloud/v1/auth/cli/token"},
	{"refreshCliToken", http.MethodPost, "/api/cloud/v1/auth/cli/refresh"},
	{"revokeCliToken", http.MethodPost, "/api/cloud/v1/auth/cli/revoke"},
	{"listCliSessions", http.MethodGet, "/api/cloud/v1/me/cli-sessions"},
	{"revokeCliSession", http.MethodDelete, "/api/cloud/v1/me/cli-sessions/{cliSessionId}"},

	// Sessions.
	{"createSession", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/sessions"},
	{"updateSession", http.MethodPatch, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}"},
	{"restoreSession", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}/restore"},
	{"resumeSession", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}/resume"},
	{"cancelTurn", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}/turns/{turnId}/cancel"},
	{"replayClientEvents", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}/chat-events"},
	{"listSessionArtifacts", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}/artifacts"},
	{"createSessionArtifactAccess", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/sessions/{sessionId}/artifacts/access"},

	// Projects and their setup.
	{"listProjects", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/projects"},
	{"getProject", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/projects/{projectId}"},
	{"deleteProject", http.MethodDelete, "/api/cloud/v1/orgs/{orgId}/projects/{projectId}"},
	{"updateProjectSettings", http.MethodPatch, "/api/cloud/v1/orgs/{orgId}/projects/{projectId}/settings"},
	{"getProjectEnvironment", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/projects/{projectId}/environment"},
	{"putProjectEnvironment", http.MethodPut, "/api/cloud/v1/orgs/{orgId}/projects/{projectId}/environment"},
	{"createProjectFromGitHub", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/github/projects"},
	{"createStandaloneProject", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/projects/standalone"},

	// GitHub.
	{"listGitHubInstallations", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/github/installations"},
	{"startGitHubInstallation", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/github/installations/start"},
	{"syncGitHubInstallation", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/github/installations/{installationId}/sync"},
	{"listGitHubRepositories", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/github/repositories"},

	// Automations.
	{"listAutomations", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/automations"},
	{"createAutomation", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/automations"},
	{"getAutomation", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/automations/{automationId}"},
	{"updateAutomation", http.MethodPatch, "/api/cloud/v1/orgs/{orgId}/automations/{automationId}"},
	{"deleteAutomation", http.MethodDelete, "/api/cloud/v1/orgs/{orgId}/automations/{automationId}"},
	{"listAutomationRuns", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/automations/{automationId}/runs"},
	{"runAutomationNow", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/automations/{automationId}/runs"},

	// Agent accounts.
	{"listAgentAccounts", http.MethodGet, "/api/cloud/v1/me/agent-accounts"},
	{"addAgentAccount", http.MethodPost, "/api/cloud/v1/me/agent-accounts"},
	{"renameAgentAccount", http.MethodPatch, "/api/cloud/v1/me/agent-accounts/{accountId}"},
	{"removeAgentAccount", http.MethodDelete, "/api/cloud/v1/me/agent-accounts/{accountId}"},
	{"makeAgentAccountDefault", http.MethodPost, "/api/cloud/v1/me/agent-accounts/{accountId}/default"},
	{"replaceAgentAccountCredential", http.MethodPut, "/api/cloud/v1/me/agent-accounts/{accountId}/credential"},
	{"listUserProviderConnections", http.MethodGet, "/api/cloud/v1/me/providers"},
	{"putUserAgentConnection", http.MethodPut, "/api/cloud/v1/me/providers/{agent}"},
	{"deleteUserAgentConnection", http.MethodDelete, "/api/cloud/v1/me/providers/{agent}"},

	// Service keys, limits, billing.
	{"listServiceKeys", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/service-keys"},
	{"createServiceKey", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/service-keys"},
	{"revokeServiceKey", http.MethodDelete, "/api/cloud/v1/orgs/{orgId}/service-keys/{keyId}"},
	{"getOrgLimits", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/limits"},
	{"putOrgLimits", http.MethodPut, "/api/cloud/v1/orgs/{orgId}/limits"},
	{"getOrgBilling", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/billing"},
	{"createBillingCheckout", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/billing/checkout"},
	{"createBillingPortal", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/billing/portal"},
	{"resetBillingUsage", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/billing/usage/reset"},

	// Orchestrator file: model checks and runs (ao validate, ao run).
	{"listUserAgentModels", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/providers/{agent}/models"},
	{"estimateRun", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/runs/estimate"},
	{"listRuns", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/runs"},
	{"createRun", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/runs"},
	{"getRun", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/runs/{runId}"},
	{"resumeRun", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/runs/{runId}/resume"},
	{"cancelRun", http.MethodPost, "/api/cloud/v1/orgs/{orgId}/runs/{runId}/cancel"},
	{"listRunUsage", http.MethodGet, "/api/cloud/v1/orgs/{orgId}/usage/runs"},
}

// TokenSource returns the bearer token for the next request.
type TokenSource func(ctx context.Context) (string, error)

// Client calls AO Cloud at BaseURL (no trailing slash) as the user whose
// token Token returns.
type Client struct {
	BaseURL string
	HTTP    *http.Client
	Token   TokenSource
	// Header is sent on every request: the caller names itself (X-AO-Client
	// and the like) so AO Cloud can count usage by client.
	Header http.Header
	// Refresh, when set, is asked once for a new token after AO Cloud
	// refuses one (401); the request is then sent again with it.
	Refresh func(ctx context.Context, rejected string) (string, error)
}

// Call calls the contract operation id, filling its path parameters in order
// from params. Only operations listed in Operations can be called, so every
// call is one the contract test checks.
func (c *Client) Call(ctx context.Context, id string, params []string, query url.Values, idempotencyKey string, body, out any) error {
	for _, op := range Operations {
		if op.ID != id {
			continue
		}
		path, err := fillPath(op.Path, params)
		if err != nil {
			return fmt.Errorf("%s: %w", id, err)
		}
		return c.do(ctx, op.Method, path, query, idempotencyKey, body, out)
	}
	return fmt.Errorf("cloudapi: %s is not a known operation", id)
}

// Do calls the operation at method and path, a path with its parameters
// filled in and an optional ?query. The pair must match an operation in
// Operations, so every call is one the contract test checks.
func (c *Client) Do(ctx context.Context, method, path string, query url.Values, idempotencyKey string, body, out any) error {
	if base, raw, ok := strings.Cut(path, "?"); ok {
		parsed, err := url.ParseQuery(raw)
		if err != nil {
			return err
		}
		if query == nil {
			query = url.Values{}
		}
		for k, v := range parsed {
			query[k] = append(query[k], v...)
		}
		path = base
	}
	if _, ok := MatchOperation(method, path); !ok {
		return fmt.Errorf("cloudapi: %s %s is not a known operation", method, path)
	}
	return c.do(ctx, method, path, query, idempotencyKey, body, out)
}

// MatchOperation finds the operation a concrete method and path call: each
// {param} of an operation's path matches one non-empty path segment.
func MatchOperation(method, path string) (Operation, bool) {
	segments := strings.Split(path, "/")
	for _, op := range Operations {
		if op.Method != method {
			continue
		}
		template := strings.Split(op.Path, "/")
		if len(template) != len(segments) {
			continue
		}
		match := true
		for i, part := range template {
			if strings.HasPrefix(part, "{") && strings.HasSuffix(part, "}") {
				match = segments[i] != ""
			} else {
				match = part == segments[i]
			}
			if !match {
				break
			}
		}
		if match {
			return op, true
		}
	}
	return Operation{}, false
}

// fillPath replaces each {param} of template, in order, with a path-escaped
// value.
func fillPath(template string, params []string) (string, error) {
	var b strings.Builder
	rest := template
	used := 0
	for {
		open := strings.IndexByte(rest, '{')
		if open < 0 {
			b.WriteString(rest)
			break
		}
		closing := strings.IndexByte(rest[open:], '}')
		if closing < 0 {
			return "", fmt.Errorf("bad path template %q", template)
		}
		name := rest[open : open+closing+1]
		if used == len(params) {
			return "", fmt.Errorf("missing path parameter %s", name)
		}
		if strings.TrimSpace(params[used]) == "" {
			return "", fmt.Errorf("empty path parameter %s", name)
		}
		b.WriteString(rest[:open])
		b.WriteString(url.PathEscape(params[used]))
		used++
		rest = rest[open+closing+1:]
	}
	if used != len(params) {
		return "", fmt.Errorf("%d path parameters for %q", len(params), template)
	}
	return b.String(), nil
}

// Download reads a file AO Cloud serves under a capability path (such as an
// artifact file's short-lived prefix) into w. The path is the credential, so
// no bearer token is sent.
func (c *Client) Download(ctx context.Context, path string, w io.Writer) (int64, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(c.BaseURL, "/")+path, http.NoBody)
	if err != nil {
		return 0, err
	}
	for name, values := range c.Header {
		req.Header[name] = values
	}
	res, err := c.httpClient().Do(req)
	if err != nil {
		return 0, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return 0, &Error{Status: res.StatusCode, RequestID: res.Header.Get("X-Request-Id")}
	}
	return io.Copy(w, res.Body)
}

func (c *Client) httpClient() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return http.DefaultClient
}

// Error is AO Cloud's error envelope with the HTTP status.
type Error struct {
	Status    int            `json:"-"`
	Code      string         `json:"code"`
	Message   string         `json:"message"`
	RequestID string         `json:"requestId"`
	Details   map[string]any `json:"details,omitempty"`
	// RetryAfter is the Retry-After header of a 429 or 503, in seconds.
	RetryAfter string `json:"-"`
}

func (e *Error) Error() string {
	var b strings.Builder
	fmt.Fprintf(&b, "Orchestrator Cloud answered %d", e.Status)
	if e.Code != "" {
		fmt.Fprintf(&b, " (%s)", e.Code)
	}
	if e.Message != "" {
		fmt.Fprintf(&b, ": %s", e.Message)
	}
	if e.RequestID != "" {
		fmt.Fprintf(&b, " (request id: %s)", e.RequestID)
	}
	return b.String()
}

// CurrentUser is the signed-in user.
type CurrentUser struct {
	ID          string `json:"id"`
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
}

// Organization is one organization the user belongs to.
type Organization struct {
	ID          string `json:"id"`
	Slug        string `json:"slug"`
	DisplayName string `json:"displayName"`
	Role        string `json:"role"`
	Kind        string `json:"kind,omitempty"`
}

// CurrentAccount is getCurrentAccount's answer.
type CurrentAccount struct {
	User          CurrentUser    `json:"user"`
	Organizations []Organization `json:"organizations"`
	// AgentAccounts says the control plane keeps several accounts per coding
	// agent (listAgentAccounts).
	AgentAccounts bool `json:"agentAccounts,omitempty"`
	// AuthKind is what the request authenticated with: workos, cli_token or
	// service_key. Older control planes leave it out.
	AuthKind string `json:"authKind,omitempty"`
	// ServiceKey is the key a service_key request used.
	ServiceKey *ServiceKeyIdentity `json:"serviceKey,omitempty"`
}

// ServiceKeyIdentity names the service key a request authenticated with.
type ServiceKeyIdentity struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	OrgID     string `json:"orgId"`
	ExpiresAt string `json:"expiresAt,omitempty"`
}

// Session is a cloud session. Fields the CLI does not show are kept in Raw so
// --json prints the session as AO Cloud returned it.
type Session struct {
	ID               string `json:"id"`
	OrgID            string `json:"orgId"`
	ProjectID        string `json:"projectId"`
	Kind             string `json:"kind"`
	Harness          string `json:"harness"`
	DisplayName      string `json:"displayName"`
	Model            string `json:"model,omitempty"`
	Status           string `json:"status"`
	ActivityState    string `json:"activityState"`
	RuntimeConnected bool   `json:"runtimeConnected"`
	IsTerminated     bool   `json:"isTerminated"`
	CreatedAt        string `json:"createdAt"`
	UpdatedAt        string `json:"updatedAt"`
	Branch           string `json:"branch,omitempty"`
	CurrentModel     string `json:"currentModel,omitempty"`
	InterfaceMode    string `json:"interfaceMode,omitempty"`
	ArtifactCount    int    `json:"artifactCount,omitempty"`
	// RuntimeState is the sandbox's state (requested, provisioning, running,
	// failed, terminated, ...); RuntimeError is why it failed.
	RuntimeState string `json:"runtimeState,omitempty"`
	RuntimeError string `json:"runtimeError,omitempty"`
	// StartupError is why the session has not started. It will not start
	// without a retry, except capacity_unavailable and provider_unavailable
	// while RuntimeState is not terminated: those start on their own.
	StartupError *StartupError `json:"startupError,omitempty"`
	ActiveTurn   *Turn         `json:"activeTurn,omitempty"`

	Raw json.RawMessage `json:"-"`
}

// StartupError is a session's start failure.
type StartupError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Turn is a session's current agent turn.
type Turn struct {
	ID           string `json:"id"`
	State        string `json:"state"`
	ErrorMessage string `json:"errorMessage,omitempty"`
}

// UnmarshalJSON keeps the whole object in Raw.
func (s *Session) UnmarshalJSON(data []byte) error {
	type plain Session
	if err := json.Unmarshal(data, (*plain)(s)); err != nil {
		return err
	}
	s.Raw = append(json.RawMessage(nil), data...)
	return nil
}

// MarshalJSON writes Raw when the session came from AO Cloud.
func (s Session) MarshalJSON() ([]byte, error) {
	if len(s.Raw) > 0 {
		return s.Raw, nil
	}
	type plain Session
	return json.Marshal(plain(s))
}

// Project is the part of a cloud project the CLI uses; Raw keeps the rest.
type Project struct {
	ID          string `json:"id"`
	OrgID       string `json:"orgId"`
	DisplayName string `json:"displayName"`

	Raw json.RawMessage `json:"-"`
}

// UnmarshalJSON keeps the whole object in Raw.
func (p *Project) UnmarshalJSON(data []byte) error {
	type plain Project
	if err := json.Unmarshal(data, (*plain)(p)); err != nil {
		return err
	}
	p.Raw = append(json.RawMessage(nil), data...)
	return nil
}

// MarshalJSON writes Raw when the project came from AO Cloud.
func (p Project) MarshalJSON() ([]byte, error) {
	if len(p.Raw) > 0 {
		return p.Raw, nil
	}
	type plain Project
	return json.Marshal(plain(p))
}

// PageInfo says whether more items follow.
type PageInfo struct {
	HasMore    bool   `json:"hasMore"`
	NextCursor string `json:"nextCursor,omitempty"`
}

// SessionPage is one page of listSessions.
type SessionPage struct {
	Items []Session `json:"items"`
	Page  PageInfo  `json:"page"`
}

// ListSessionsOptions filters and pages listSessions.
type ListSessionsOptions struct {
	ProjectID string
	Limit     int
	Cursor    string
}

// StandaloneAgentInput is createStandaloneAgent's body.
type StandaloneAgentInput struct {
	Harness         string `json:"harness"`
	DisplayName     string `json:"displayName"`
	Prompt          string `json:"prompt"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	ApprovalMode    string `json:"approvalMode,omitempty"`
	Provider        string `json:"provider,omitempty"`
}

// StandaloneAgent is createStandaloneAgent's answer.
type StandaloneAgent struct {
	Project Project `json:"project"`
	Session Session `json:"session"`
}

// MessageInput is sendMessage's body.
type MessageInput struct {
	Text string `json:"text"`
}

// DeletedSession is deleteSession's answer.
type DeletedSession struct {
	Session struct {
		ID           string `json:"id"`
		DesiredState string `json:"desiredState"`
	} `json:"session"`
}

// CurrentAccount calls getCurrentAccount.
func (c *Client) CurrentAccount(ctx context.Context) (CurrentAccount, error) {
	var out CurrentAccount
	err := c.do(ctx, http.MethodGet, "/api/cloud/v1/me", nil, "", nil, &out)
	return out, err
}

// ListSessions calls listSessions for one page.
func (c *Client) ListSessions(ctx context.Context, orgID string, opts ListSessionsOptions) (SessionPage, error) {
	query := url.Values{}
	if opts.ProjectID != "" {
		query.Set("projectId", opts.ProjectID)
	}
	if opts.Limit > 0 {
		query.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		query.Set("cursor", opts.Cursor)
	}
	var out SessionPage
	err := c.do(ctx, http.MethodGet, orgPath(orgID, "sessions"), query, "", nil, &out)
	return out, err
}

// GetSession calls getSession.
func (c *Client) GetSession(ctx context.Context, orgID, sessionID string) (Session, error) {
	var out struct {
		Session Session `json:"session"`
	}
	err := c.do(ctx, http.MethodGet, orgPath(orgID, "sessions", sessionID), nil, "", nil, &out)
	return out.Session, err
}

// DeleteSession calls deleteSession.
func (c *Client) DeleteSession(ctx context.Context, orgID, sessionID string) (DeletedSession, error) {
	var out DeletedSession
	err := c.do(ctx, http.MethodDelete, orgPath(orgID, "sessions", sessionID), nil, "", nil, &out)
	return out, err
}

// SendMessage calls sendMessage and returns the appended event as AO Cloud
// sent it.
func (c *Client) SendMessage(ctx context.Context, orgID, sessionID, idempotencyKey string, in MessageInput) (json.RawMessage, error) {
	var out struct {
		Event json.RawMessage `json:"event"`
	}
	err := c.do(ctx, http.MethodPost, orgPath(orgID, "sessions", sessionID, "messages"), nil, idempotencyKey, in, &out)
	return out.Event, err
}

// CreateStandaloneAgent calls createStandaloneAgent.
func (c *Client) CreateStandaloneAgent(ctx context.Context, orgID, idempotencyKey string, in StandaloneAgentInput) (StandaloneAgent, error) {
	var out StandaloneAgent
	err := c.do(ctx, http.MethodPost, orgPath(orgID, "standalone-agents"), nil, idempotencyKey, in, &out)
	return out, err
}

func orgPath(orgID string, segments ...string) string {
	parts := make([]string, 0, 2+len(segments))
	parts = append(parts, "/api/cloud/v1/orgs", url.PathEscape(orgID))
	for _, segment := range segments {
		parts = append(parts, url.PathEscape(segment))
	}
	return strings.Join(parts, "/")
}

func (c *Client) do(ctx context.Context, method, path string, query url.Values, idempotencyKey string, body, out any) error {
	token := ""
	if c.Token != nil {
		var err error
		if token, err = c.Token(ctx); err != nil {
			return err
		}
	}
	target := strings.TrimRight(c.BaseURL, "/") + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	var payload []byte
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return err
		}
	}
	err := c.send(ctx, method, target, token, idempotencyKey, payload, out)
	var apiErr *Error
	if token == "" || c.Refresh == nil || !errors.As(err, &apiErr) || apiErr.Status != http.StatusUnauthorized {
		return err
	}
	// The token was refused (revoked, or rotated elsewhere): renew it once.
	fresh, refreshErr := c.Refresh(ctx, token)
	if refreshErr != nil {
		return refreshErr
	}
	return c.send(ctx, method, target, fresh, idempotencyKey, payload, out)
}

// send makes one request; an empty token sends no Authorization header.
func (c *Client) send(ctx context.Context, method, target, token, idempotencyKey string, payload []byte, out any) error {
	var reader io.Reader = http.NoBody
	if payload != nil {
		reader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return err
	}
	for name, values := range c.Header {
		req.Header[name] = values
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Accept", "application/json")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", idempotencyKey)
	}
	res, err := c.httpClient().Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	data, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		return err
	}
	if res.StatusCode >= 300 {
		apiErr := &Error{}
		_ = json.Unmarshal(data, apiErr)
		apiErr.Status = res.StatusCode
		apiErr.RetryAfter = res.Header.Get("Retry-After")
		if apiErr.RequestID == "" {
			apiErr.RequestID = res.Header.Get("X-Request-Id")
		}
		return apiErr
	}
	if out == nil || len(bytes.TrimSpace(data)) == 0 {
		return nil
	}
	return json.Unmarshal(data, out)
}
