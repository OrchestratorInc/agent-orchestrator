package mcpauth_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

const (
	verifier    = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-and-some-more"
	redirectURI = "http://127.0.0.1:53682/callback"
)

func challengeFor(v string) string {
	sum := sha256.Sum256([]byte(v))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now }
func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

type harness struct {
	t      *testing.T
	svc    *mcpauth.Service
	srv    *httptest.Server
	clock  *clock
	client *http.Client
	// lastClientID is the client signIn registered, as a real client keeps it.
	lastClientID string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	return newHarnessWith(t, nil)
}

// newHarnessWith lets a test wrap the real store, for example to inject
// failures.
func newHarnessWith(t *testing.T, wrap func(mcpauth.Store) mcpauth.Store) *harness {
	t.Helper()
	clk := &clock{now: time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)}
	var store mcpauth.Store = sqlitetest.MustOpen(t)
	if wrap != nil {
		store = wrap(store)
	}
	svc := mcpauth.New(store, mcpauth.Options{Now: clk.Now, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/oauth-protected-resource/api/v1/mcp", svc.ProtectedResourceMetadata)
	mux.HandleFunc("GET /.well-known/oauth-authorization-server", svc.AuthorizationServerMetadata)
	mux.HandleFunc("POST /oauth/register", svc.Register)
	mux.HandleFunc("/oauth/authorize", svc.Authorize)
	mux.HandleFunc("POST /oauth/token", svc.Token)
	mux.HandleFunc("POST /oauth/revoke", svc.Revoke)
	mux.HandleFunc("POST /api/v1/mcp", func(w http.ResponseWriter, r *http.Request) {
		caller, err := svc.Authenticate(r)
		if err != nil {
			mcpauth.WriteUnauthorized(w, r, err)
			return
		}
		_ = json.NewEncoder(w).Encode(caller)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &harness{t: t, svc: svc, srv: srv, clock: clk, client: client}
}

func (h *harness) do(req *http.Request) (*http.Response, string) {
	h.t.Helper()
	resp, err := h.client.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp, string(body)
}

func (h *harness) postForm(path string, form url.Values, origin string) (*http.Response, map[string]any) {
	h.t.Helper()
	req, _ := http.NewRequest(http.MethodPost, h.srv.URL+path, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	resp, body := h.do(req)
	var out map[string]any
	_ = json.Unmarshal([]byte(body), &out)
	return resp, out
}

func (h *harness) register(redirects ...string) string {
	h.t.Helper()
	if len(redirects) == 0 {
		redirects = []string{redirectURI}
	}
	body, _ := json.Marshal(map[string]any{"client_name": "Claude Code", "redirect_uris": redirects, "token_endpoint_auth_method": "none"})
	req, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/oauth/register", strings.NewReader(string(body)))
	resp, raw := h.do(req)
	if resp.StatusCode != http.StatusCreated {
		h.t.Fatalf("register = %d %s", resp.StatusCode, raw)
	}
	var out map[string]any
	_ = json.Unmarshal([]byte(raw), &out)
	if out["token_endpoint_auth_method"] != "none" {
		h.t.Fatalf("register = %v", out)
	}
	return out["client_id"].(string)
}

func authorizeQuery(clientID string, extra map[string]string) url.Values {
	q := url.Values{
		"response_type":         {"code"},
		"client_id":             {clientID},
		"redirect_uri":          {redirectURI},
		"code_challenge":        {challengeFor(verifier)},
		"code_challenge_method": {"S256"},
		"state":                 {"st-1"},
		"scope":                 {"read full"},
	}
	for k, v := range extra {
		if v == "" {
			q.Del(k)
		} else {
			q.Set(k, v)
		}
	}
	return q
}

var requestIDPattern = regexp.MustCompile(`name="request" value="([^"]+)"`)

// openApproval loads the approval page and returns its request id.
func (h *harness) openApproval(clientID string) string {
	h.t.Helper()
	req, _ := http.NewRequest(http.MethodGet, h.srv.URL+"/oauth/authorize?"+authorizeQuery(clientID, nil).Encode(), nil)
	resp, body := h.do(req)
	if resp.StatusCode != http.StatusOK {
		h.t.Fatalf("authorize page = %d %s", resp.StatusCode, body)
	}
	if !strings.Contains(resp.Header.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		h.t.Fatalf("approval page lacks frame protection: %v", resp.Header)
	}
	// Under no-referrer, browsers post the form with "Origin: null" and the
	// approval is refused; same-origin keeps the real Origin.
	if got := resp.Header.Get("Referrer-Policy"); got != "same-origin" || strings.Contains(body, `name="referrer"`) {
		h.t.Fatalf("approval page referrer policy = %q", got)
	}
	// Enter in the code field submits the form's first button.
	if a, d := strings.Index(body, `value="approve"`), strings.Index(body, `value="deny"`); a < 0 || d < 0 || a > d {
		h.t.Fatalf("Approve must come before Deny in the form: approve=%d deny=%d", a, d)
	}
	if !strings.Contains(body, ">Orchestrator</span>") {
		h.t.Fatal("approval page lacks the Orchestrator wordmark")
	}
	m := requestIDPattern.FindStringSubmatch(body)
	if m == nil {
		h.t.Fatalf("no request id in page: %s", body)
	}
	return m[1]
}

func (h *harness) approve(requestID, code, scope string) *http.Response {
	h.t.Helper()
	resp, _ := h.postForm("/oauth/authorize", url.Values{"request": {requestID}, "code": {code}, "scope": {scope}, "decision": {"approve"}}, h.srv.URL)
	return resp
}

func (h *harness) pairingCode() string {
	h.t.Helper()
	code, _, err := h.svc.IssuePairingCode()
	if err != nil {
		h.t.Fatal(err)
	}
	return code
}

// signIn runs the whole flow and returns the issued tokens.
func (h *harness) signIn(scope string) (clientID, access, refresh string) {
	h.t.Helper()
	clientID = h.register()
	h.lastClientID = clientID
	resp := h.approve(h.openApproval(clientID), h.pairingCode(), scope)
	if resp.StatusCode != http.StatusSeeOther {
		h.t.Fatalf("approve = %d", resp.StatusCode)
	}
	loc, _ := url.Parse(resp.Header.Get("Location"))
	if loc.Host != "127.0.0.1:53682" || loc.Query().Get("state") != "st-1" || loc.Query().Get("iss") != h.srv.URL {
		h.t.Fatalf("redirect = %s", loc)
	}
	tokResp, tok := h.postForm("/oauth/token", url.Values{
		"grant_type": {"authorization_code"}, "code": {loc.Query().Get("code")}, "client_id": {clientID},
		"redirect_uri": {redirectURI}, "code_verifier": {verifier}, "resource": {h.srv.URL + "/api/v1/mcp"},
	}, "")
	if tokResp.StatusCode != http.StatusOK || tok["token_type"] != "Bearer" || tok["scope"] != scope {
		h.t.Fatalf("token = %d %v", tokResp.StatusCode, tok)
	}
	if tokResp.Header.Get("Cache-Control") != "no-store" {
		h.t.Fatal("token response may be cached")
	}
	return clientID, tok["access_token"].(string), tok["refresh_token"].(string)
}

func (h *harness) callMCP(token string) (int, http.Header, mcpauth.Caller) {
	h.t.Helper()
	req, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/api/v1/mcp", strings.NewReader("{}"))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, body := h.do(req)
	var caller mcpauth.Caller
	_ = json.Unmarshal([]byte(body), &caller)
	return resp.StatusCode, resp.Header, caller
}

func TestMetadataPointsAtThisDaemon(t *testing.T) {
	h := newHarness(t)
	resp, body := h.do(mustGet(h.srv.URL + "/.well-known/oauth-protected-resource/api/v1/mcp"))
	var prm map[string]any
	_ = json.Unmarshal([]byte(body), &prm)
	if resp.StatusCode != http.StatusOK || prm["resource"] != h.srv.URL+"/api/v1/mcp" {
		t.Fatalf("protected resource = %d %v", resp.StatusCode, prm)
	}
	_, body = h.do(mustGet(h.srv.URL + "/.well-known/oauth-authorization-server"))
	var asm map[string]any
	_ = json.Unmarshal([]byte(body), &asm)
	if asm["issuer"] != h.srv.URL || asm["token_endpoint"] != h.srv.URL+"/oauth/token" ||
		asm["code_challenge_methods_supported"].([]any)[0] != "S256" {
		t.Fatalf("authorization server = %v", asm)
	}
}

func mustGet(u string) *http.Request {
	req, _ := http.NewRequest(http.MethodGet, u, nil)
	return req
}

func TestFullSignInRefreshAndReuse(t *testing.T) {
	h := newHarness(t)
	status, header, _ := h.callMCP("")
	if status != http.StatusUnauthorized || !strings.Contains(header.Get("WWW-Authenticate"), `resource_metadata="`+h.srv.URL+`/.well-known/oauth-protected-resource/api/v1/mcp"`) {
		t.Fatalf("anonymous call = %d %v", status, header)
	}

	_, access, refresh := h.signIn("full")
	status, _, caller := h.callMCP(access)
	if status != http.StatusOK || caller.Scope != domain.MCPScopeFull || caller.App != "Claude Code" || caller.GrantID == "" {
		t.Fatalf("signed-in call = %d %+v", status, caller)
	}
	apps, err := h.svc.ListApps(t.Context())
	if err != nil || len(apps) != 1 || apps[0].Name != "Claude Code" || apps[0].Scope != domain.MCPScopeFull {
		t.Fatalf("apps = %+v, %v", apps, err)
	}

	// Refresh rotates both tokens.
	clientID := h.lastClientID
	resp, tok := h.postForm("/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}, "client_id": {clientID}}, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("refresh = %d %v", resp.StatusCode, tok)
	}
	newAccess := tok["access_token"].(string)
	if status, _, _ := h.callMCP(access); status != http.StatusUnauthorized {
		t.Fatalf("old access token still works: %d", status)
	}
	if status, _, _ := h.callMCP(newAccess); status != http.StatusOK {
		t.Fatalf("new access token refused: %d", status)
	}

	// Presenting the rotated-away refresh token revokes the whole grant.
	resp, tok = h.postForm("/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}, "client_id": {clientID}}, "")
	if resp.StatusCode != http.StatusBadRequest || tok["error"] != "invalid_grant" {
		t.Fatalf("reused refresh = %d %v", resp.StatusCode, tok)
	}
	if status, _, _ := h.callMCP(newAccess); status != http.StatusUnauthorized {
		t.Fatalf("grant survived refresh-token reuse: %d", status)
	}
}

func TestReadOnlyApprovalAndExpiryAndRevoke(t *testing.T) {
	h := newHarness(t)
	_, access, _ := h.signIn("read")
	status, _, caller := h.callMCP(access)
	if status != http.StatusOK || caller.Scope != domain.MCPScopeRead {
		t.Fatalf("read-only call = %d %+v", status, caller)
	}
	h.clock.Advance(mcpauth.AccessTokenTTL)
	status, header, _ := h.callMCP(access)
	if status != http.StatusUnauthorized || !strings.Contains(header.Get("WWW-Authenticate"), `error="invalid_token"`) {
		t.Fatalf("expired token = %d %v", status, header)
	}

	_, access, refresh := h.signIn("full")
	apps, _ := h.svc.ListApps(t.Context())
	if err := h.svc.RevokeApp(t.Context(), apps[len(apps)-1].ID); err != nil {
		t.Fatal(err)
	}
	if status, _, _ := h.callMCP(access); status != http.StatusUnauthorized {
		t.Fatalf("revoked app still works: %d", status)
	}
	if err := h.svc.RevokeApp(t.Context(), apps[len(apps)-1].ID); !errors.Is(err, mcpauth.ErrAppNotFound) {
		t.Fatalf("second revoke = %v", err)
	}
	resp, tok := h.postForm("/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}, "client_id": {h.lastClientID}}, "")
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("revoked refresh = %d %v", resp.StatusCode, tok)
	}
}

func TestRevokeEndpoint(t *testing.T) {
	h := newHarness(t)
	_, access, refresh := h.signIn("full")
	if resp, _ := h.postForm("/oauth/revoke", url.Values{"token": {refresh}}, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("revoke = %d", resp.StatusCode)
	}
	if status, _, _ := h.callMCP(access); status != http.StatusUnauthorized {
		t.Fatalf("revoking the refresh token must revoke the grant: %d", status)
	}
	if resp, _ := h.postForm("/oauth/revoke", url.Values{"token": {"unknown"}}, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("unknown token revoke = %d", resp.StatusCode)
	}
	if resp, _ := h.postForm("/oauth/revoke", url.Values{"token": {access}}, "https://evil.example"); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("browser revoke = %d", resp.StatusCode)
	}
}

func TestAuthorizeRefusals(t *testing.T) {
	h := newHarness(t)
	clientID := h.register()
	get := func(q url.Values) (*http.Response, string) {
		return h.do(mustGet(h.srv.URL + "/oauth/authorize?" + q.Encode()))
	}
	// Problems with the client or its redirect never redirect.
	for name, q := range map[string]url.Values{
		"unknown client":        authorizeQuery("c_nope", nil),
		"unregistered redirect": authorizeQuery(clientID, map[string]string{"redirect_uri": "http://127.0.0.1:53682/other"}),
		"foreign redirect":      authorizeQuery(clientID, map[string]string{"redirect_uri": "https://evil.example/cb"}),
		"missing redirect":      authorizeQuery(clientID, map[string]string{"redirect_uri": ""}),
		"encoded path":          authorizeQuery(clientID, map[string]string{"redirect_uri": "http://127.0.0.1:61000/call%62ack"}),
	} {
		resp, _ := get(q)
		if resp.StatusCode != http.StatusBadRequest || resp.Header.Get("Location") != "" {
			t.Errorf("%s: %d location=%q", name, resp.StatusCode, resp.Header.Get("Location"))
		}
	}
	// Problems with the request redirect back with an error.
	for name, tc := range map[string]struct {
		extra map[string]string
		want  string
	}{
		"no pkce":         {map[string]string{"code_challenge": ""}, "invalid_request"},
		"plain pkce":      {map[string]string{"code_challenge_method": "plain"}, "invalid_request"},
		"long challenge":  {map[string]string{"code_challenge": challengeFor(verifier) + "A"}, "invalid_request"},
		"bad challenge":   {map[string]string{"code_challenge": challengeFor(verifier)[:42] + "."}, "invalid_request"},
		"token response":  {map[string]string{"response_type": "token"}, "unsupported_response_type"},
		"unknown scope":   {map[string]string{"scope": "admin"}, "invalid_scope"},
		"other resource":  {map[string]string{"resource": "http://127.0.0.1:1/api/v1/mcp"}, "invalid_target"},
		"foreign host rs": {map[string]string{"resource": "https://evil.example/api/v1/mcp"}, "invalid_target"},
	} {
		resp, _ := get(authorizeQuery(clientID, tc.extra))
		loc, _ := url.Parse(resp.Header.Get("Location"))
		if resp.StatusCode != http.StatusSeeOther || loc.Query().Get("error") != tc.want || loc.Query().Get("state") != "st-1" {
			t.Errorf("%s: %d %s", name, resp.StatusCode, loc)
		}
	}
	// A loopback redirect on another port is the same registered redirect.
	resp, _ := get(authorizeQuery(clientID, map[string]string{"redirect_uri": "http://127.0.0.1:61000/callback"}))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("other loopback port refused: %d", resp.StatusCode)
	}
}

func TestApprovalRefusals(t *testing.T) {
	h := newHarness(t)
	clientID := h.register()
	id := h.openApproval(clientID)
	code := h.pairingCode()

	for name, origin := range map[string]string{"no origin": "", "foreign origin": "https://evil.example", "other port": "http://127.0.0.1:1"} {
		resp, _ := h.postForm("/oauth/authorize", url.Values{"request": {id}, "code": {code}, "scope": {"full"}, "decision": {"approve"}}, origin)
		if resp.StatusCode != http.StatusForbidden {
			t.Errorf("%s: %d", name, resp.StatusCode)
		}
	}
	if resp := h.approve("not-a-request", code, "full"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unknown request = %d", resp.StatusCode)
	}
	// Wrong codes re-render the page until the limit, then deny.
	for i := 0; i < 4; i++ {
		if resp := h.approve(id, "WRONGCOD", "full"); resp.StatusCode != http.StatusOK {
			t.Fatalf("wrong code %d = %d", i, resp.StatusCode)
		}
	}
	resp := h.approve(id, "WRONGCOD", "full")
	loc, _ := url.Parse(resp.Header.Get("Location"))
	if resp.StatusCode != http.StatusSeeOther || loc.Query().Get("error") != "access_denied" {
		t.Fatalf("fifth wrong code = %d %s", resp.StatusCode, loc)
	}
	if resp := h.approve(id, code, "full"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("abandoned request reusable: %d", resp.StatusCode)
	}

	// Deny redirects with access_denied and spends nothing.
	id = h.openApproval(clientID)
	resp, _ = h.postForm("/oauth/authorize", url.Values{"request": {id}, "decision": {"deny"}}, h.srv.URL)
	loc, _ = url.Parse(resp.Header.Get("Location"))
	if resp.StatusCode != http.StatusSeeOther || loc.Query().Get("error") != "access_denied" {
		t.Fatalf("deny = %d %s", resp.StatusCode, loc)
	}

	// A pairing code works once.
	if resp := h.approve(h.openApproval(clientID), code, "read"); resp.StatusCode != http.StatusSeeOther {
		t.Fatalf("good code = %d", resp.StatusCode)
	}
	if resp := h.approve(h.openApproval(clientID), code, "read"); resp.StatusCode != http.StatusOK {
		t.Fatalf("a used code must be refused (page re-rendered): %d", resp.StatusCode)
	}

	// An approval page expires.
	id = h.openApproval(clientID)
	h.clock.Advance(11 * time.Minute)
	if resp := h.approve(id, h.pairingCode(), "read"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expired approval = %d", resp.StatusCode)
	}
}

func (h *harness) approvedCode(clientID string) string {
	h.t.Helper()
	resp := h.approve(h.openApproval(clientID), h.pairingCode(), "full")
	loc, _ := url.Parse(resp.Header.Get("Location"))
	return loc.Query().Get("code")
}

func TestTokenRefusals(t *testing.T) {
	h := newHarness(t)
	clientID := h.register()
	exchange := func(code string, override map[string]string, origin string) (*http.Response, map[string]any) {
		form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {clientID}, "redirect_uri": {redirectURI}, "code_verifier": {verifier}}
		for k, v := range override {
			form.Set(k, v)
		}
		return h.postForm("/oauth/token", form, origin)
	}
	for name, override := range map[string]map[string]string{
		"wrong verifier": {"code_verifier": strings.Repeat("x", 50)},
		"wrong redirect": {"redirect_uri": "http://127.0.0.1:53682/other"},
		"wrong client":   {"client_id": "c_other"},
		"wrong resource": {"resource": "http://127.0.0.1:1/api/v1/mcp"},
	} {
		code := h.approvedCode(clientID)
		resp, out := exchange(code, override, "")
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: %d %v", name, resp.StatusCode, out)
		}
		// A failed exchange still uses the code up.
		if resp, _ := exchange(code, nil, ""); resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: code survived a failed exchange", name)
		}
	}
	code := h.approvedCode(clientID)
	if resp, _ := exchange(code, nil, "https://evil.example"); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("browser token request = %d", resp.StatusCode)
	}
	code = h.approvedCode(clientID)
	h.clock.Advance(61 * time.Second)
	if resp, _ := exchange(code, nil, ""); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expired code = %d", resp.StatusCode)
	}
	code = h.approvedCode(clientID)
	if resp, _ := exchange(code, nil, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("good exchange = %d", resp.StatusCode)
	}
	if resp, _ := exchange(code, nil, ""); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("reused code = %d", resp.StatusCode)
	}
	if resp, out := h.postForm("/oauth/token", url.Values{"grant_type": {"password"}}, ""); resp.StatusCode != http.StatusBadRequest || out["error"] != "unsupported_grant_type" {
		t.Fatalf("password grant = %d %v", resp.StatusCode, out)
	}
}

func TestRefreshCannotWidenScope(t *testing.T) {
	h := newHarness(t)
	_, _, refresh := h.signIn("read")
	resp, out := h.postForm("/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}, "client_id": {h.lastClientID}, "scope": {"full"}}, "")
	if resp.StatusCode != http.StatusBadRequest || out["error"] != "invalid_scope" {
		t.Fatalf("widening refresh = %d %v", resp.StatusCode, out)
	}
	resp, out = h.postForm("/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}, "client_id": {"c_other"}}, "")
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("refresh by another client = %d %v", resp.StatusCode, out)
	}
}

func TestRegisterValidation(t *testing.T) {
	h := newHarness(t)
	post := func(body, origin string) *http.Response {
		req, _ := http.NewRequest(http.MethodPost, h.srv.URL+"/oauth/register", strings.NewReader(body))
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		resp, _ := h.do(req)
		return resp
	}
	for name, body := range map[string]string{
		"not json":        `{`,
		"trailing json":   `{"redirect_uris":["http://127.0.0.1:1/cb"]}{}`,
		"no redirects":    `{"client_name":"x","redirect_uris":[]}`,
		"remote redirect": `{"redirect_uris":["https://evil.example/cb"]}`,
		"custom scheme":   `{"redirect_uris":["myapp://cb"]}`,
		"fragment":        `{"redirect_uris":["http://127.0.0.1:1/cb#x"]}`,
		"implicit grant":  `{"redirect_uris":["http://127.0.0.1:1/cb"],"grant_types":["implicit"]}`,
	} {
		if resp := post(body, ""); resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: %d", name, resp.StatusCode)
		}
	}
	if resp := post(`{"redirect_uris":["http://localhost:1/cb"]}`, "https://evil.example"); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("browser registration = %d", resp.StatusCode)
	}
	for i := 0; i < 32; i++ {
		if resp := post(`{"client_name":"bulk\u0000 app","redirect_uris":["http://[::1]:1/cb"]}`, ""); resp.StatusCode != http.StatusCreated {
			t.Fatalf("registration %d = %d", i, resp.StatusCode)
		}
	}
	if resp := post(`{"redirect_uris":["http://127.0.0.1:1/cb"]}`, ""); resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("33rd unapproved client = %d", resp.StatusCode)
	}
	h.clock.Advance(25 * time.Hour)
	if resp := post(`{"redirect_uris":["http://127.0.0.1:1/cb"]}`, ""); resp.StatusCode != http.StatusCreated {
		t.Fatalf("stale clients were not pruned: %d", resp.StatusCode)
	}
}

func TestAuthenticateChecksResource(t *testing.T) {
	h := newHarness(t)
	_, access, _ := h.signIn("full")
	// The same token presented to a daemon on another port is not for it.
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:1/api/v1/mcp", nil)
	req.Header.Set("Authorization", "Bearer "+access)
	if _, err := h.svc.Authenticate(req); !errors.Is(err, mcpauth.ErrInvalidToken) {
		t.Fatalf("other port = %v", err)
	}
	// localhost and 127.0.0.1 name the same daemon.
	u, _ := url.Parse(h.srv.URL)
	req = httptest.NewRequest(http.MethodPost, "http://localhost:"+u.Port()+"/api/v1/mcp", nil)
	req.Header.Set("Authorization", "bearer "+access)
	if _, err := h.svc.Authenticate(req); err != nil {
		t.Fatalf("localhost alias = %v", err)
	}
	req.Header.Set("Authorization", "Basic abc")
	if _, err := h.svc.Authenticate(req); !errors.Is(err, mcpauth.ErrNoToken) {
		t.Fatalf("basic auth = %v", err)
	}
}

// faultyStore fails chosen calls on top of the real store.
type faultyStore struct {
	mcpauth.Store
	rotateLost bool // RotateMCPGrant reports another request won the race
	deleteErr  error
}

func (f *faultyStore) RotateMCPGrant(ctx context.Context, g domain.MCPGrant, old string) error {
	if f.rotateLost {
		return domain.ErrMCPGrantNotFound
	}
	return f.Store.RotateMCPGrant(ctx, g, old)
}

func (f *faultyStore) DeleteMCPGrant(ctx context.Context, id string) error {
	if f.deleteErr != nil {
		return f.deleteErr
	}
	return f.Store.DeleteMCPGrant(ctx, id)
}

func TestConcurrentRefreshLoserRevokesGrant(t *testing.T) {
	fs := &faultyStore{}
	h := newHarnessWith(t, func(s mcpauth.Store) mcpauth.Store { fs.Store = s; return fs })
	_, access, refresh := h.signIn("full")
	fs.rotateLost = true
	resp, tok := h.postForm("/oauth/token", url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}, "client_id": {h.lastClientID}}, "")
	if resp.StatusCode != http.StatusBadRequest || tok["error"] != "invalid_grant" {
		t.Fatalf("losing refresh = %d %v", resp.StatusCode, tok)
	}
	if status, _, _ := h.callMCP(access); status != http.StatusUnauthorized {
		t.Fatalf("grant survived a refresh token used twice: %d", status)
	}
}

func TestReuseRevocationFailureIsRetryable(t *testing.T) {
	fs := &faultyStore{}
	h := newHarnessWith(t, func(s mcpauth.Store) mcpauth.Store { fs.Store = s; return fs })
	_, _, refresh := h.signIn("full")
	form := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {refresh}, "client_id": {h.lastClientID}}
	if resp, tok := h.postForm("/oauth/token", form, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("refresh = %d %v", resp.StatusCode, tok)
	}
	fs.deleteErr = errors.New("disk full")
	resp, tok := h.postForm("/oauth/token", form, "")
	if resp.StatusCode != http.StatusServiceUnavailable || tok["error"] != "temporarily_unavailable" {
		t.Fatalf("reuse with failed revocation = %d %v", resp.StatusCode, tok)
	}
	// Once storage recovers, the same reuse still revokes the grant.
	fs.deleteErr = nil
	if resp, tok := h.postForm("/oauth/token", form, ""); resp.StatusCode != http.StatusBadRequest || tok["error"] != "invalid_grant" {
		t.Fatalf("reuse after recovery = %d %v", resp.StatusCode, tok)
	}
	if apps, err := h.svc.ListApps(t.Context()); err != nil || len(apps) != 0 {
		t.Fatalf("apps after reuse = %+v, %v", apps, err)
	}
}

func TestFullCodeTableKeepsPairingCode(t *testing.T) {
	h := newHarness(t)
	clientID := h.register()
	for i := 0; i < 32; i++ {
		if resp := h.approve(h.openApproval(clientID), h.pairingCode(), "read"); resp.StatusCode != http.StatusSeeOther {
			t.Fatalf("approval %d = %d", i, resp.StatusCode)
		}
	}
	code := h.pairingCode()
	resp := h.approve(h.openApproval(clientID), code, "read")
	loc, _ := url.Parse(resp.Header.Get("Location"))
	if resp.StatusCode != http.StatusSeeOther || loc.Query().Get("error") != "temporarily_unavailable" {
		t.Fatalf("approval with a full code table = %d %s", resp.StatusCode, loc)
	}
	// The refused approval did not spend the pairing code.
	h.clock.Advance(61 * time.Second)
	resp = h.approve(h.openApproval(clientID), code, "read")
	loc, _ = url.Parse(resp.Header.Get("Location"))
	if resp.StatusCode != http.StatusSeeOther || loc.Query().Get("code") == "" {
		t.Fatalf("pairing code was burned by the refused approval: %d %s", resp.StatusCode, loc)
	}
}
