package mcpserver

import (
	"net/http"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
)

const testAgentToken = "aoa_0123456789abcdef"

func asTokenCaller(t *testing.T, token string) {
	t.Helper()
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv("AO_TOKEN", token)
}

func TestTheDaemonLearnsWhoCallsFromTheSessionOrTheToken(t *testing.T) {
	sessions := map[string]func() (int, string){"GET /api/v1/sessions": fixed(200, `{"sessions":[]}`)}
	t.Run("an outside agent sends its token", func(t *testing.T) {
		daemon := startFakeDaemon(t, sessions)
		asTokenCaller(t, testAgentToken)
		if text, isError := callTool(t, "session_list", nil); isError {
			t.Fatalf("session_list failed: %s", text)
		}
		call := daemon.last(t, "GET", "/api/v1/sessions")
		if call.bearer != "Bearer "+testAgentToken || call.caller != "" {
			t.Fatalf("bearer = %q, caller = %q", call.bearer, call.caller)
		}
	})
	t.Run("a session sends itself and not the token", func(t *testing.T) {
		daemon := startFakeDaemon(t, sessions)
		t.Setenv("AO_TOKEN", testAgentToken)
		if text, isError := callTool(t, "session_list", nil); isError {
			t.Fatalf("session_list failed: %s", text)
		}
		call := daemon.last(t, "GET", "/api/v1/sessions")
		if call.bearer != "" || call.caller != "ao-1" {
			t.Fatalf("bearer = %q, caller = %q", call.bearer, call.caller)
		}
	})
	t.Run("a value that is not an agent token is refused before any call", func(t *testing.T) {
		daemon := startFakeDaemon(t, sessions)
		asTokenCaller(t, "sk-not-ours")
		text, isError := callTool(t, "session_list", nil)
		if !isError || !strings.Contains(text, "AO_TOKEN is not an agent token") || len(daemon.seen()) != 0 {
			t.Fatalf("isError = %v, calls = %+v, text = %s", isError, daemon.seen(), text)
		}
	})
}

func TestATokenCallerRunsActToolsAndTheDaemonDecides(t *testing.T) {
	t.Run("the grant allows it", func(t *testing.T) {
		daemon := startFakeDaemon(t, map[string]func() (int, string){"POST /api/v1/sessions/ao-2/send": fixed(200, `{"ok":true}`)})
		asTokenCaller(t, testAgentToken)
		if text, isError := callTool(t, "session_send", map[string]any{"sessionId": "ao-2", "message": "status?"}); isError {
			t.Fatalf("session_send failed: %s", text)
		}
		calls := daemon.seen()
		if len(calls) != 1 || calls[0].bearer != "Bearer "+testAgentToken {
			t.Fatalf("calls = %+v", calls)
		}
	})
	t.Run("the grant refuses it", func(t *testing.T) {
		startFakeDaemon(t, map[string]func() (int, string){
			"POST /api/v1/sessions/ao-2/send": fixed(403, `{"message":"This token's grant does not allow session.send","code":"GRANT_REFUSED"}`),
		})
		asTokenCaller(t, testAgentToken)
		text, isError := callTool(t, "session_send", map[string]any{"sessionId": "ao-2", "message": "status?"})
		if !isError || !strings.Contains(text, "GRANT_REFUSED") || !strings.Contains(text, "does not allow session.send") {
			t.Fatalf("isError = %v, text = %s", isError, text)
		}
	})
}

func TestEveryToolRouteIsACatalogAction(t *testing.T) {
	routes := map[string][2]string{}
	for _, tool := range catalog {
		if tool.route != nil {
			routes[tool.name] = [2]string{tool.route.method, tool.route.path}
		}
	}
	for name, route := range map[string][2]string{
		"capabilities (agents)":      {http.MethodGet, "agents"},
		"capabilities (accounts)":    {http.MethodGet, "agents/accounts"},
		"session_read (history)":     {http.MethodGet, "sessions/{sessionId}/history"},
		"session_read (chat)":        {http.MethodGet, "sessions/{sessionId}/conversation"},
		"session_wait":               {http.MethodGet, "sessions/{sessionId}"},
		"pending_respond (approval)": {http.MethodPost, "sessions/{sessionId}/conversation/approvals/{requestId}/resolve"},
		"pending_respond (input)":    {http.MethodPost, "sessions/{sessionId}/conversation/inputs/{requestId}/resolve"},
		"session_spawn":              {http.MethodPost, "sessions"},
		"session_fork":               {http.MethodPost, "sessions/{sessionId}/fork"},
		"session_switch":             {http.MethodPost, "sessions/{sessionId}/provider-switch"},
		"session_restore (read)":     {http.MethodGet, "sessions/{sessionId}"},
		"session_restore":            {http.MethodPost, "sessions/{sessionId}/restore"},
		"session_restore (resume)":   {http.MethodPost, "sessions/{sessionId}/resume-agent"},
		"report":                     {http.MethodPost, "reports"},
	} {
		routes[name] = route
	}
	if len(routes) < 30 {
		t.Fatalf("only %d tool routes found: the routed tools no longer record their route", len(routes))
	}
	for name, route := range routes {
		if _, ok := access.ActionForRoute(route[0], "/api/v1/"+route[1]); !ok {
			t.Errorf("%s calls %s /api/v1/%s, which is not in the action catalog, so a token caller always gets a refusal", name, route[0], route[1])
		}
	}
}

func TestActionsListsTheCatalogOrShowsOneAction(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/access/actions":               fixed(200, `{"actions":[{"id":"session.list","level":"read","allowed":true}]}`),
		"GET /api/v1/access/actions/session.spawn": fixed(200, `{"action":{"id":"session.spawn","level":"operate","parameters":[]}}`),
	})
	if text, isError := callTool(t, "actions", nil); isError || !strings.Contains(text, `"session.list"`) {
		t.Fatalf("list: isError = %v, text = %s", isError, text)
	}
	if text, isError := callTool(t, "actions", map[string]any{"action": "session.spawn"}); isError || !strings.Contains(text, `"operate"`) {
		t.Fatalf("show: isError = %v, text = %s", isError, text)
	}
	daemon.last(t, "GET", "/api/v1/access/actions/session.spawn")
}

const renameAction = `{"action":{"id":"session.rename","level":"operate","method":"PATCH","path":"/api/v1/sessions/{sessionId}",` +
	`"parameters":[{"name":"sessionId","in":"path"}],"body":{"type":"object"}}}`

const listAction = `{"action":{"id":"session.list","level":"read","method":"GET","path":"/api/v1/sessions",` +
	`"parameters":[{"name":"project","in":"query"},{"name":"limit","in":"query"}]}}`

func TestCallBuildsTheRequestOfTheAction(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/access/actions/session.rename": fixed(200, renameAction),
		"GET /api/v1/access/actions/session.list":   fixed(200, listAction),
		"GET /api/v1/sessions/ao-1/conversation":    fixed(200, bypassConversation),
		"PATCH /api/v1/sessions/ao-2":               fixed(200, `{"session":{"id":"ao-2"}}`),
		"GET /api/v1/sessions":                      fixed(200, `{"sessions":[]}`),
	})
	if text, isError := callTool(t, "call", map[string]any{"action": "session.rename", "input": map[string]any{"sessionId": "ao-2", "displayName": "Checkout"}}); isError {
		t.Fatalf("rename failed: %s", text)
	}
	if body := daemon.last(t, "PATCH", "/api/v1/sessions/ao-2").body; body != `{"displayName":"Checkout"}` {
		t.Errorf("rename body = %s", body)
	}
	if text, isError := callTool(t, "call", map[string]any{"action": "session.list", "input": map[string]any{"project": "api", "limit": 5}}); isError {
		t.Fatalf("list failed: %s", text)
	}
	if query := daemon.last(t, "GET", "/api/v1/sessions").query; query != "limit=5&project=api" {
		t.Errorf("list query = %s", query)
	}
	text, isError := callTool(t, "call", map[string]any{"action": "session.list", "input": map[string]any{"colour": "red"}})
	if !isError || !strings.Contains(text, "session.list takes no colour") {
		t.Errorf("unknown key: isError = %v, text = %s", isError, text)
	}
}

func TestCallHoldsASessionToFullAccessForActionsThatChangeSomething(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/access/actions/session.rename": fixed(200, renameAction),
		"GET /api/v1/access/actions/session.list":   fixed(200, listAction),
		"GET /api/v1/sessions/ao-1/conversation":    fixed(200, `{"settings":{"approvalMode":"default"}}`),
		"GET /api/v1/sessions":                      fixed(200, `{"sessions":[]}`),
	})
	text, isError := callTool(t, "call", map[string]any{"action": "session.rename", "input": map[string]any{"sessionId": "ao-2", "displayName": "Checkout"}})
	if !isError || !strings.Contains(text, "full access") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	for _, call := range daemon.seen() {
		if call.method == http.MethodPatch {
			t.Fatalf("the rename reached the daemon: %+v", call)
		}
	}
	if text, isError := callTool(t, "call", map[string]any{"action": "session.list"}); isError {
		t.Fatalf("a read action was refused: %s", text)
	}
}
