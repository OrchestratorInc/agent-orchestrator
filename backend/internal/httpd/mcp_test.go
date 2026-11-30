package httpd

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

const mcpTestVerifier = "a-long-enough-pkce-code-verifier-for-the-mcp-wiring-test-0123456789"

type mcpRig struct {
	t      *testing.T
	srv    *httptest.Server
	client *http.Client
}

func newMCPRig(t *testing.T, withAuth bool) *mcpRig {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	deps := APIDeps{}
	if withAuth {
		deps.MCPAuth = mcpauth.New(sqlitetest.MustOpen(t), mcpauth.Options{Log: log})
	}
	srv := httptest.NewServer(NewRouterWithControl(config.Config{}, log, nil, deps, ControlDeps{}))
	t.Cleanup(srv.Close)
	return &mcpRig{t: t, srv: srv, client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

func (g *mcpRig) send(method, path, body string, header map[string]string) (*http.Response, string) {
	g.t.Helper()
	req, err := http.NewRequest(method, g.srv.URL+path, strings.NewReader(body))
	if err != nil {
		g.t.Fatal(err)
	}
	for k, v := range header {
		if k == "Host" {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	resp, err := g.client.Do(req)
	if err != nil {
		g.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp, string(raw)
}

var mcpRequestIDPattern = regexp.MustCompile(`name="request" value="([^"]+)"`)

// signIn runs the OAuth flow through the real router, as Claude Code and the
// user's browser would, and returns an access token.
func (g *mcpRig) signIn(scope string) string {
	g.t.Helper()
	redirect := "http://127.0.0.1:53682/callback"
	resp, body := g.send(http.MethodPost, "/oauth/register", `{"client_name":"Claude Code","redirect_uris":["`+redirect+`"]}`, nil)
	if resp.StatusCode != http.StatusCreated {
		g.t.Fatalf("register = %d %s", resp.StatusCode, body)
	}
	var client struct {
		ClientID string `json:"client_id"`
	}
	_ = json.Unmarshal([]byte(body), &client)
	sum := sha256.Sum256([]byte(mcpTestVerifier))
	q := url.Values{
		"response_type": {"code"}, "client_id": {client.ClientID}, "redirect_uri": {redirect},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}, "code_challenge_method": {"S256"}, "state": {"s"},
	}
	// The browser navigation that opens the page carries fetch metadata but no
	// Origin; the CORS boundary must let it through.
	resp, page := g.send(http.MethodGet, "/oauth/authorize?"+q.Encode(), "", map[string]string{"Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"})
	m := mcpRequestIDPattern.FindStringSubmatch(page)
	if resp.StatusCode != http.StatusOK || m == nil {
		g.t.Fatalf("approval page = %d %s", resp.StatusCode, page)
	}
	resp, body = g.send(http.MethodPost, "/api/v1/mcp/pairing-code", "", nil)
	var pairing struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal([]byte(body), &pairing)
	if resp.StatusCode != http.StatusOK || pairing.Code == "" {
		g.t.Fatalf("pairing code = %d %s", resp.StatusCode, body)
	}
	form := url.Values{"request": {m[1]}, "code": {pairing.Code}, "scope": {scope}, "decision": {"approve"}}
	resp, _ = g.send(http.MethodPost, "/oauth/authorize", form.Encode(), map[string]string{
		"Content-Type": "application/x-www-form-urlencoded", "Origin": g.srv.URL, "Sec-Fetch-Site": "same-origin",
	})
	loc, _ := url.Parse(resp.Header.Get("Location"))
	if resp.StatusCode != http.StatusSeeOther || loc.Query().Get("code") == "" {
		g.t.Fatalf("approve = %d %s", resp.StatusCode, loc)
	}
	tokenForm := url.Values{"grant_type": {"authorization_code"}, "code": {loc.Query().Get("code")}, "client_id": {client.ClientID}, "redirect_uri": {redirect}, "code_verifier": {mcpTestVerifier}}
	resp, body = g.send(http.MethodPost, "/oauth/token", tokenForm.Encode(), map[string]string{"Content-Type": "application/x-www-form-urlencoded"})
	var tok struct {
		AccessToken string `json:"access_token"`
	}
	_ = json.Unmarshal([]byte(body), &tok)
	if resp.StatusCode != http.StatusOK || tok.AccessToken == "" {
		g.t.Fatalf("token = %d %s", resp.StatusCode, body)
	}
	return tok.AccessToken
}

func (g *mcpRig) rpc(token, body string, extra map[string]string) (*http.Response, map[string]any) {
	g.t.Helper()
	header := map[string]string{"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
	if token != "" {
		header["Authorization"] = "Bearer " + token
	}
	for k, v := range extra {
		header[k] = v
	}
	resp, raw := g.send(http.MethodPost, "/api/v1/mcp", body, header)
	var out map[string]any
	_ = json.Unmarshal([]byte(raw), &out)
	return resp, out
}

func toolText(t *testing.T, out map[string]any) (string, bool) {
	t.Helper()
	result, ok := out["result"].(map[string]any)
	if !ok {
		t.Fatalf("no result: %v", out)
	}
	content := result["content"].([]any)
	isError, _ := result["isError"].(bool)
	return content[0].(map[string]any)["text"].(string), isError
}

func TestMCPEndpointEndToEnd(t *testing.T) {
	g := newMCPRig(t, true)

	resp, _ := g.rpc("", `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`, nil)
	if resp.StatusCode != http.StatusUnauthorized || !strings.Contains(resp.Header.Get("WWW-Authenticate"), "/.well-known/oauth-protected-resource/api/v1/mcp") {
		t.Fatalf("anonymous = %d %v", resp.StatusCode, resp.Header)
	}
	resp, body := g.send(http.MethodGet, "/.well-known/oauth-protected-resource/api/v1/mcp", "", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, g.srv.URL+"/api/v1/mcp") {
		t.Fatalf("resource metadata = %d %s", resp.StatusCode, body)
	}

	token := g.signIn("full")
	resp, out := g.rpc(token, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`, nil)
	if resp.StatusCode != http.StatusOK || out["result"].(map[string]any)["protocolVersion"] != "2025-06-18" {
		t.Fatalf("initialize = %d %v", resp.StatusCode, out)
	}
	if resp, _ := g.rpc(token, `{"jsonrpc":"2.0","method":"notifications/initialized"}`, nil); resp.StatusCode != http.StatusAccepted {
		t.Fatalf("notification = %d", resp.StatusCode)
	}
	_, out = g.rpc(token, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`, map[string]string{"MCP-Protocol-Version": "2025-06-18"})
	if tools := out["result"].(map[string]any)["tools"].([]any); len(tools) != 32 {
		t.Fatalf("tools = %d", len(tools))
	}
	_, out = g.rpc(token, `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"status","arguments":{}}}`, nil)
	if text, isErr := toolText(t, out); isErr || !strings.Contains(text, `"app": "Claude Code"`) {
		t.Fatalf("status = %s", text)
	}
	// session_list replays GET /api/v1/sessions through this router; with no
	// session service wired, that route answers 501 and the tool reports it.
	_, out = g.rpc(token, `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"session_list","arguments":{}}}`, nil)
	if text, isErr := toolText(t, out); !isErr || !strings.Contains(text, "NOT_IMPLEMENTED") {
		t.Fatalf("replayed session_list = %v %s", isErr, text)
	}
	if resp, _ := g.rpc(token, `{"jsonrpc":"2.0","id":5,"method":"ping"}`, map[string]string{"MCP-Protocol-Version": "1999-01-01"}); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad protocol version = %d", resp.StatusCode)
	}

	// Browsers and rebinding pages are refused even with a valid token.
	if resp, _ := g.rpc(token, `{"jsonrpc":"2.0","id":6,"method":"ping"}`, map[string]string{"Origin": "https://evil.example"}); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("browser origin = %d", resp.StatusCode)
	}
	if resp, _ := g.rpc(token, `{"jsonrpc":"2.0","id":7,"method":"ping"}`, map[string]string{"Host": "evil.example"}); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign host = %d", resp.StatusCode)
	}
	if resp, _ := g.send(http.MethodPost, "/oauth/register", `{"redirect_uris":["http://127.0.0.1:1/cb"]}`, map[string]string{"Host": "evil.example"}); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("oauth under foreign host = %d", resp.StatusCode)
	}
	if resp, _ := g.send(http.MethodGet, "/api/v1/mcp", "", nil); resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET /api/v1/mcp = %d", resp.StatusCode)
	}

	// Settings lists the app; revoking it ends its access.
	resp, body = g.send(http.MethodGet, "/api/v1/mcp/apps", "", nil)
	var apps struct {
		Apps []struct {
			ID     string `json:"id"`
			Name   string `json:"name"`
			Access string `json:"access"`
		} `json:"apps"`
	}
	_ = json.Unmarshal([]byte(body), &apps)
	if resp.StatusCode != http.StatusOK || len(apps.Apps) != 1 || apps.Apps[0].Name != "Claude Code" || apps.Apps[0].Access != "full" {
		t.Fatalf("apps = %d %s", resp.StatusCode, body)
	}
	if resp, _ := g.send(http.MethodGet, "/api/v1/mcp/apps", "", map[string]string{"Origin": "https://evil.example"}); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("apps from a web page = %d", resp.StatusCode)
	}
	if resp, _ := g.send(http.MethodDelete, "/api/v1/mcp/apps/"+apps.Apps[0].ID, "", nil); resp.StatusCode != http.StatusNoContent {
		t.Fatalf("revoke = %d", resp.StatusCode)
	}
	if resp, _ := g.send(http.MethodDelete, "/api/v1/mcp/apps/"+apps.Apps[0].ID, "", nil); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("second revoke = %d", resp.StatusCode)
	}
	if resp, _ := g.rpc(token, `{"jsonrpc":"2.0","id":8,"method":"ping"}`, nil); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked token = %d", resp.StatusCode)
	}
}

func TestMCPReadOnlyAppSeesOnlyReadTools(t *testing.T) {
	g := newMCPRig(t, true)
	token := g.signIn("read")
	_, out := g.rpc(token, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`, nil)
	if tools := out["result"].(map[string]any)["tools"].([]any); len(tools) != 15 {
		t.Fatalf("read-only tools = %d", len(tools))
	}
	_, out = g.rpc(token, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"session_kill","arguments":{"session":"x"}}}`, nil)
	if out["error"] == nil {
		t.Fatalf("read-only app called session_kill: %v", out)
	}
}

func TestMCPApprovalPageCORSBoundary(t *testing.T) {
	g := newMCPRig(t, true)
	// A cross-site form post to the approval page is stopped by CORS.
	resp, body := g.send(http.MethodPost, "/oauth/authorize", "request=x&decision=approve", map[string]string{
		"Content-Type": "application/x-www-form-urlencoded", "Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site",
	})
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(body, "ORIGIN_FORBIDDEN") {
		t.Fatalf("cross-site approval = %d %s", resp.StatusCode, body)
	}
	// Other OAuth endpoints never accept browser requests.
	resp, _ = g.send(http.MethodPost, "/oauth/token", "grant_type=x", map[string]string{"Content-Type": "application/x-www-form-urlencoded", "Origin": g.srv.URL})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("browser token request = %d", resp.StatusCode)
	}
}

func TestMCPRoutesWithoutAuthAnswerNotImplemented(t *testing.T) {
	g := newMCPRig(t, false)
	if resp, _ := g.rpc("", `{"jsonrpc":"2.0","id":1,"method":"ping"}`, nil); resp.StatusCode != http.StatusNotImplemented {
		t.Fatalf("unwired MCP = %d", resp.StatusCode)
	}
	if resp, _ := g.send(http.MethodGet, "/.well-known/oauth-authorization-server", "", nil); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unwired OAuth = %d", resp.StatusCode)
	}
}

func TestLANListenerBlocksMCP(t *testing.T) {
	for _, path := range []string{
		"/api/v1/mcp", "/api/v1/mcp/apps", "/api/v1/mcp/apps/g_1", "/api/v1/mcp/pairing-code",
		"/oauth/authorize", "/oauth/token", "/oauth/register", "/oauth/revoke",
		"/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/api/v1/mcp",
		"/.well-known/oauth-authorization-server",
	} {
		if !isLANControlBlockedPath(path) {
			t.Errorf("LAN listener serves %s", path)
		}
	}
	if isLANControlBlockedPath("/api/v1/mcpx") {
		t.Error("prefix matching is by path segment")
	}
}
