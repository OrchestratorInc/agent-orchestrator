// Package cloudapi is a small client for the AO Cloud API
// (contracts/cloud/openapi.yaml). It covers only the operations the `ao cloud`
// commands use; Operations lists them so a contract test can check that each
// one still exists.
package cloudapi

import (
	"bytes"
	"context"
	"encoding/json"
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
}

// TokenSource returns the bearer token for the next request.
type TokenSource func(ctx context.Context) (string, error)

// Client calls AO Cloud at BaseURL (no trailing slash) as the user whose
// token Token returns.
type Client struct {
	BaseURL string
	HTTP    *http.Client
	Token   TokenSource
}

// Error is AO Cloud's error envelope with the HTTP status.
type Error struct {
	Status    int            `json:"-"`
	Code      string         `json:"code"`
	Message   string         `json:"message"`
	RequestID string         `json:"requestId"`
	Details   map[string]any `json:"details,omitempty"`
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

	Raw json.RawMessage `json:"-"`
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
	token, err := c.Token(ctx)
	if err != nil {
		return err
	}
	target := strings.TrimRight(c.BaseURL, "/") + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	var reader io.Reader = http.NoBody
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", idempotencyKey)
	}
	client := c.HTTP
	if client == nil {
		client = http.DefaultClient
	}
	res, err := client.Do(req)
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
