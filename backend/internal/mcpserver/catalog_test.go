package mcpserver

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/jsonschema-go/jsonschema"
)

type daemonCall struct{ method, path, query, body, bearer, caller string }

type fakeDaemon struct {
	mu     sync.Mutex
	calls  []daemonCall
	routes map[string]func() (int, string)
}

func (d *fakeDaemon) seen() []daemonCall {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]daemonCall(nil), d.calls...)
}

func (d *fakeDaemon) reads(path string) int {
	n := 0
	for _, call := range d.seen() {
		if call.method == http.MethodGet && call.path == path {
			n++
		}
	}
	return n
}

func fastWait(t *testing.T, poll time.Duration) {
	saved := [3]time.Duration{waitPollInterval, quietAfterWork, quietNeverWorked}
	waitPollInterval, quietAfterWork, quietNeverWorked = poll, poll, 4*poll
	t.Cleanup(func() { waitPollInterval, quietAfterWork, quietNeverWorked = saved[0], saved[1], saved[2] })
}

func (d *fakeDaemon) last(t *testing.T, method, path string) daemonCall {
	t.Helper()
	calls := d.seen()
	for i := len(calls) - 1; i >= 0; i-- {
		if calls[i].method == method && calls[i].path == path {
			return calls[i]
		}
	}
	t.Fatalf("no %s %s among %+v", method, path, calls)
	return daemonCall{}
}

const bypassConversation = `{"settings":{"approvalMode":"bypass-permissions"}}`

func startFakeDaemon(t *testing.T, routes map[string]func() (int, string)) *fakeDaemon {
	t.Helper()
	daemon := &fakeDaemon{routes: routes}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		daemon.mu.Lock()
		daemon.calls = append(daemon.calls, daemonCall{r.Method, r.URL.Path, r.URL.RawQuery, string(body), r.Header.Get("Authorization"), r.Header.Get("X-AO-Caller-Session")})
		daemon.mu.Unlock()
		respond, ok := daemon.routes[r.Method+" "+r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"message":"no route","code":"NOT_FOUND"}`)
			return
		}
		status, payload := respond()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, payload)
	}))
	t.Cleanup(srv.Close)
	cfg := setConfigEnv(t)
	writeRunFileFor(t, cfg, srv)
	t.Setenv("AO_SESSION_ID", "ao-1")
	t.Setenv("AO_TOKEN", "")
	t.Setenv("AO_SHELL_TERMINAL", "")
	return daemon
}

func fixed(status int, payload string) func() (int, string) {
	return func() (int, string) { return status, payload }
}

func runMCPOpen(t *testing.T, want int, lines ...string) []mcpReply {
	t.Helper()
	return runMCPOpenThen(t, want, nil, lines...)
}

func runMCPOpenThen(t *testing.T, want int, beforeClose func(), lines ...string) []mcpReply {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	served := make(chan error, 1)
	go func() {
		served <- Serve(context.Background(), inR, outW, NewDaemonClient(), "test")
		_ = outW.Close()
	}()
	go func() {
		for _, line := range append([]string{mcpInitialize, `{"jsonrpc":"2.0","method":"notifications/initialized"}`}, lines...) {
			_, _ = io.WriteString(inW, line+"\n")
		}
	}()
	scanner := bufio.NewScanner(outR)
	scanner.Buffer(make([]byte, 1<<20), 1<<26)
	var replies []mcpReply
	for len(replies) < want && scanner.Scan() {
		var reply mcpReply
		if err := json.Unmarshal(scanner.Bytes(), &reply); err != nil {
			t.Fatalf("reply %q: %v", scanner.Text(), err)
		}
		// Skip the initialize reply and server notifications.
		if reply.ID == nil || string(reply.ID) == `"init"` {
			continue
		}
		replies = append(replies, reply)
	}
	if beforeClose != nil {
		beforeClose()
	}
	_ = inW.Close()
	go func() { _, _ = io.Copy(io.Discard, outR) }()
	if err := <-served; err != nil {
		t.Fatalf("Serve: %v", err)
	}
	return replies
}

func callTool(t *testing.T, tool string, args map[string]any) (string, bool) {
	t.Helper()
	replies := runMCPOpen(t, 1, mcpCall(tool, args))
	if len(replies) != 1 || replies[0].Error != nil || len(replies[0].Result.Content) != 1 {
		t.Fatalf("reply = %+v", replies)
	}
	result := replies[0].Result
	checkStructuredContent(t, tool, result.Content[0].Text, result.IsError, result.StructuredContent)
	return result.Content[0].Text, result.IsError
}

func checkStructuredContent(t *testing.T, tool, text string, isError bool, structured json.RawMessage) {
	t.Helper()
	if isError || !strings.HasPrefix(text, "{") {
		if len(structured) > 0 {
			t.Errorf("%s: structuredContent on an error or non-object result: %s", tool, structured)
		}
		return
	}
	var fromText, fromStructured any
	if err := json.Unmarshal([]byte(text), &fromText); err != nil {
		t.Fatalf("%s text is not JSON: %v", tool, err)
	}
	if err := json.Unmarshal(structured, &fromStructured); err != nil || !reflect.DeepEqual(fromText, fromStructured) {
		t.Fatalf("%s: structuredContent %s does not match the text %s", tool, structured, text)
	}
	output, typed := toolOutputs[tool]
	if !typed {
		return
	}
	raw, _ := json.Marshal(output)
	var schema jsonschema.Schema
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatalf("%s output schema: %v", tool, err)
	}
	resolved, err := schema.Resolve(nil)
	if err != nil {
		t.Fatalf("%s output schema: %v", tool, err)
	}
	if err := resolved.Validate(fromStructured); err != nil {
		t.Errorf("%s result does not match its output schema: %v\n%s", tool, err, text)
	}
}

func TestCatalogToolsListTheShapeOfTheirResult(t *testing.T) {
	setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "aa-47")
	replies := runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	outputs := map[string]map[string]any{}
	for _, tool := range replies[0].Result.Tools {
		outputs[tool.Name] = tool.OutputSchema
	}
	for _, tool := range catalog {
		output := outputs[tool.name]
		if tool.name == "call" {
			if output != nil {
				t.Errorf("call returns any action's answer, so it must not list an output schema: %v", output)
			}
			continue
		}
		if output["type"] != "object" {
			t.Errorf("%s output schema = %v", tool.name, output)
		}
	}
	for name := range toolOutputs {
		if _, ok := outputs[name]; !ok {
			t.Errorf("toolOutputs names %q, which is not a listed tool", name)
		}
	}
}

func TestAResultOverTheCapIsAnErrorWithoutStructuredContent(t *testing.T) {
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": fixed(200, `{"session":{"id":"ao-2","displayName":"`+strings.Repeat("n", maxToolResultChars)+`"}}`),
	})
	text, isError := callTool(t, "session_get", map[string]any{"sessionId": "ao-2"})
	if !isError || !strings.Contains(text, "[cut: ") || !strings.Contains(text, "narrow the request") {
		t.Fatalf("isError = %v, text tail = %q", isError, text[max(0, len(text)-120):])
	}
}

func TestAWriteOverTheCapStillReportsSuccess(t *testing.T) {
	filters, _ := json.Marshal(slices.Repeat([]string{"label:ready"}, 6_000))
	env := map[string]any{}
	for i := range 1_000 {
		env[fmt.Sprintf("VAR_%04d", i)] = strings.Repeat("v", 64)
	}
	envJSON, _ := json.Marshal(env)
	env["automation"] = map[string]any{"id": "auto-1"}
	topLevel, _ := json.Marshal(env)
	longID := strings.Repeat("a", 120)
	notes, _ := json.Marshal(slices.Repeat([]string{strings.Repeat("n", 400)}, 300))
	for name, c := range map[string]struct{ response, want string }{
		"one long prompt":       {`{"automation":{"id":"auto-1","prompt":"` + strings.Repeat("p", 60_000) + `"}}`, `"id":"auto-1"`},
		"many short filters":    {`{"automation":{"id":"auto-1","hookFilters":` + string(filters) + `}}`, `"automation":{"id":"auto-1"}`},
		"many long notes":       {`{"automation":{"id":"` + longID + `","notes":` + string(notes) + `}}`, `"id":"` + longID + `"`},
		"many short map values": {`{"automation":{"id":"` + longID + `","env":` + string(envJSON) + `}}`, `"automation":{"id":"` + longID + `"}`},
		"many top-level fields": {string(topLevel), `{"cut":"The action completed.`},
	} {
		t.Run(name, func(t *testing.T) {
			startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
				"POST /api/v1/automations":               fixed(201, c.response),
			})
			text, isError := callTool(t, "automation_create", map[string]any{
				"projectId": "p1", "displayName": "Nightly", "prompt": "Triage", "kind": "worker", "timezone": "UTC",
			})
			if isError || len(text) > maxToolResultChars || !strings.Contains(text, c.want) || !strings.Contains(text, `"cut":"The action completed.`) {
				t.Fatalf("isError = %v, len = %d, text head = %q", isError, len(text), text[:min(len(text), 160)])
			}
		})
	}
}

func TestAReadActionOverTheCapThroughCallIsAnError(t *testing.T) {
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/access/actions/session.list": fixed(200, listAction),
		"GET /api/v1/sessions":                    fixed(200, `{"sessions":[{"id":"ao-2","displayName":"`+strings.Repeat("n", maxToolResultChars)+`"}]}`),
	})
	text, isError := callTool(t, "call", map[string]any{"action": "session.list"})
	if !isError || !strings.Contains(text, "narrow the request") {
		t.Fatalf("isError = %v, text tail = %q", isError, text[max(0, len(text)-120):])
	}
}

func TestCatalogToolsAreListedWithValidSchemas(t *testing.T) {
	setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "aa-47")
	replies := runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	listed := map[string]bool{}
	for _, tool := range replies[0].Result.Tools {
		if listed[tool.Name] {
			t.Errorf("tool %q is listed twice", tool.Name)
		}
		listed[tool.Name] = true
	}
	for _, tool := range catalog {
		if !listed[tool.name] {
			t.Errorf("tool %q is not listed", tool.name)
		}
		for _, name := range tool.required {
			if _, ok := tool.props[name]; !ok {
				t.Errorf("tool %q requires %q, which its schema does not define", tool.name, name)
			}
		}
		if readOnly := tool.definition().Annotations.ReadOnlyHint; readOnly != !tool.act {
			t.Errorf("tool %q readOnlyHint = %v, act = %v", tool.name, readOnly, tool.act)
		}
	}
	if !listed["html_render"] {
		t.Error("html_render is no longer listed")
	}
}

func TestReadToolCallsItsRouteAndTrimsTheAnswer(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions": fixed(200, `{"total":2,"sessions":[{"id":"ao-2","status":"working","activity":{"state":"active"},"artifactFiles":["big"],"provisionSteps":[1,2]},`+
			`{"id":"ao-3","status":"idle","activity":{"state":"idle"},"lastTurnError":"Insufficient balance"},`+
			`{"id":"ao-4","status":"terminated","isTerminated":true,"lastTurnError":"old limit","provisionError":"old failure"}]}`),
	})
	text, isError := callTool(t, "session_list", map[string]any{"projectId": "proj", "active": true})
	if isError {
		t.Fatalf("session_list failed: %s", text)
	}
	if got := daemon.last(t, "GET", "/api/v1/sessions").query; got != "active=true&limit=50&project=proj" {
		t.Errorf("query = %q", got)
	}
	if strings.Contains(text, "artifactFiles") || !strings.Contains(text, `"activity":"active"`) || !strings.Contains(text, `"id":"ao-2"`) ||
		!strings.Contains(text, `"lastTurnError":"Insufficient balance"`) || !strings.Contains(text, `"id":"ao-4"`) ||
		strings.Contains(text, "old limit") || strings.Contains(text, "old failure") {
		t.Errorf("answer = %s", text)
	}
	if len(daemon.seen()) != 1 {
		t.Errorf("a read tool checked the permission mode: %+v", daemon.seen())
	}
}

func TestActToolNeedsFullAccess(t *testing.T) {
	for _, tc := range []struct {
		name, conversation string
		wantSend           bool
	}{
		{"default mode is refused", `{"settings":{"approvalMode":"default"}}`, false},
		// Codex runs its default with no approvals or sandbox and shows it as Full access.
		{"Codex default mode is full access", `{"harness":"codex","settings":{"approvalMode":"default"}}`, true},
		{"Codex approve-for-me is refused", `{"harness":"codex","settings":{"approvalMode":"auto"}}`, false},
		{"Agy auto-approve is full access", `{"harness":"agy","settings":{"approvalMode":"auto"}}`, true},
		{"Agy default mode is refused", `{"harness":"agy","settings":{"approvalMode":"default"}}`, false},
		{"Claude default mode is refused", `{"harness":"claude-code","settings":{"approvalMode":"default"}}`, false},
		{"unset mode is refused", `{"settings":{}}`, false},
		{"full access runs", bypassConversation, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			daemon := startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-1/conversation": fixed(200, tc.conversation),
				"POST /api/v1/sessions/ao-2/send":        fixed(200, `{"ok":true}`),
			})
			text, isError := callTool(t, "session_send", map[string]any{"sessionId": "ao-2", "message": "status?"})
			sent := false
			for _, call := range daemon.seen() {
				sent = sent || call.method == "POST"
			}
			if sent != tc.wantSend || isError == tc.wantSend {
				t.Fatalf("sent = %v, isError = %v, text = %s", sent, isError, text)
			}
			if !tc.wantSend && !strings.Contains(text, "full access") {
				t.Errorf("refusal does not say what to do: %s", text)
			}
			if tc.wantSend {
				if body := daemon.last(t, "POST", "/api/v1/sessions/ao-2/send").body; !strings.Contains(body, `"senderSessionId":"ao-1"`) || !strings.Contains(body, `"message":"status?"`) {
					t.Errorf("send body = %s", body)
				}
			}
		})
	}
}

// An agent reloads itself whatever its permission mode; reloading another
// session changes that session, so it needs full access like the other act tools.
func TestSessionReloadNeedsFullAccessOnlyForAnotherSession(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, `{"settings":{"approvalMode":"default"}}`),
		"POST /api/v1/sessions/ao-1/reload":      fixed(202, `{"sessionId":"ao-1","alreadyPending":false}`),
		"POST /api/v1/sessions/ao-2/reload":      fixed(202, `{"sessionId":"ao-2","alreadyPending":false}`),
	})
	if text, isError := callTool(t, "session_reload", map[string]any{}); isError || !strings.Contains(text, `"sessionId":"ao-1"`) {
		t.Fatalf("reloading this session: isError = %v, text = %s", isError, text)
	}
	text, isError := callTool(t, "session_reload", map[string]any{"sessionId": "ao-2"})
	if !isError || !strings.Contains(text, "full access") {
		t.Fatalf("reloading another session: isError = %v, text = %s", isError, text)
	}
	for _, call := range daemon.seen() {
		if call.path == "/api/v1/sessions/ao-2/reload" {
			t.Fatal("another session was reloaded without full access")
		}
	}
}

func TestASessionCanStartAndSteerItsOwnSubagentsInAnyModeButPlan(t *testing.T) {
	const auto, plan = `{"settings":{"approvalMode":"auto"}}`, `{"settings":{"approvalMode":"auto","planMode":true}}`
	for _, tc := range []struct {
		name, conversation, tool string
		args                     map[string]any
		want                     string
	}{
		{"start", auto, "subagent_start", map[string]any{"task": "review it", "agent": "codex", "title": "Review"}, "POST /api/v1/sessions"},
		{"start while planning", plan, "subagent_start", map[string]any{"task": "review it"}, ""},
		{"start a session", auto, "session_spawn", map[string]any{"prompt": "fix it", "projectId": "proj"}, "POST /api/v1/sessions"},
		{"start a session while planning", plan, "session_spawn", map[string]any{"prompt": "fix it", "projectId": "proj"}, ""},
		{"message its subagent", auto, "session_send", map[string]any{"sessionId": "ao-9", "message": "also check x"}, "POST /api/v1/sessions/ao-9/send"},
		{"message its subagent while planning", plan, "session_send", map[string]any{"sessionId": "ao-9", "message": "also check x"}, ""},
		{"stop its subagent", auto, "session_interrupt", map[string]any{"sessionId": "ao-9"}, "POST /api/v1/sessions/ao-9/stop-turn"},
		{"message another's subagent", auto, "session_send", map[string]any{"sessionId": "ao-8", "message": "x"}, ""},
		{"message a worker it started", auto, "session_send", map[string]any{"sessionId": "ao-7", "message": "x"}, ""},
		{"answer its subagent's question", auto, "pending_respond", map[string]any{"sessionId": "ao-9", "requestId": "r", "action": "decline"}, "POST /api/v1/sessions/ao-9/conversation/inputs/r/resolve"},
		{"answer its worker's question", auto, "pending_respond", map[string]any{"sessionId": "ao-7", "requestId": "r", "action": "accept"}, "POST /api/v1/sessions/ao-7/conversation/inputs/r/resolve"},
		{"approve for its worker", auto, "pending_respond", map[string]any{"sessionId": "ao-7", "requestId": "r", "decisionId": "allow"}, ""},
		{"answer another project's worker", auto, "pending_respond", map[string]any{"sessionId": "ao-6", "requestId": "r", "action": "accept"}, ""},
		{"approve for its subagent", auto, "pending_respond", map[string]any{"sessionId": "ao-9", "requestId": "r", "decisionId": "allow"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			daemon := startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-1/conversation":                      fixed(200, tc.conversation),
				"GET /api/v1/sessions/ao-9":                                   fixed(200, `{"session":{"id":"ao-9","kind":"subagent","parentSessionId":"ao-1"}}`),
				"GET /api/v1/sessions/ao-8":                                   fixed(200, `{"session":{"id":"ao-8","kind":"subagent","parentSessionId":"ao-2"}}`),
				"GET /api/v1/sessions/ao-7":                                   fixed(200, `{"session":{"id":"ao-7","kind":"worker","parentSessionId":"ao-1","projectId":"proj"}}`),
				"GET /api/v1/sessions/ao-6":                                   fixed(200, `{"session":{"id":"ao-6","kind":"worker","projectId":"other"}}`),
				"GET /api/v1/sessions/ao-1":                                   fixed(200, `{"session":{"id":"ao-1","kind":"orchestrator","projectId":"proj"}}`),
				"POST /api/v1/sessions/ao-7/conversation/inputs/r/resolve":    fixed(200, `{"ok":true}`),
				"POST /api/v1/sessions":                                       fixed(201, `{"session":{"id":"ao-9","harness":"codex","displayName":"Review"}}`),
				"POST /api/v1/sessions/ao-9/send":                             fixed(200, `{"ok":true}`),
				"POST /api/v1/sessions/ao-9/stop-turn":                        fixed(200, `{"ok":true}`),
				"POST /api/v1/sessions/ao-9/conversation/inputs/r/resolve":    fixed(200, `{"ok":true}`),
				"POST /api/v1/sessions/ao-9/conversation/approvals/r/resolve": fixed(200, `{"ok":true}`),
			})
			text, isError := callTool(t, tc.tool, tc.args)
			got := ""
			for _, call := range daemon.seen() {
				if call.method == "POST" {
					got = call.method + " " + call.path
				}
			}
			if got != tc.want || isError != (tc.want == "") {
				t.Fatalf("called %q, want %q; isError = %v, text = %s", got, tc.want, isError, text)
			}
			if tc.tool == "subagent_start" && tc.want != "" {
				body := daemon.last(t, "POST", "/api/v1/sessions").body
				for _, field := range []string{`"kind":"subagent"`, `"parentSessionId":"ao-1"`, `"prompt":"review it"`, `"harness":"codex"`} {
					if !strings.Contains(body, field) {
						t.Errorf("body = %s, want %s", body, field)
					}
				}
			}
		})
	}
}

func TestAnOutsideAgentStartsASubagentForTheSessionItNames(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": fixed(200, `{"session":{"id":"ao-2","projectId":"proj"}}`),
		"POST /api/v1/sessions":     fixed(201, `{"session":{"id":"ao-9","harness":"codex","displayName":"Review"}}`),
	})
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv("AO_TOKEN", testAgentToken)
	if text, isError := callTool(t, "subagent_start", map[string]any{"task": "review it"}); !isError || !strings.Contains(text, "sessionId is required") {
		t.Fatalf("with no session: %s", text)
	}
	text, isError := callTool(t, "subagent_start", map[string]any{"task": "review it", "sessionId": "ao-2"})
	var body map[string]any
	if err := json.Unmarshal([]byte(daemon.last(t, "POST", "/api/v1/sessions").body), &body); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"kind": "subagent", "parentSessionId": "ao-2", "senderSessionId": "", "projectId": "proj", "prompt": "review it"}
	if isError || !reflect.DeepEqual(body, want) || !strings.Contains(text, "session_wait") {
		t.Fatalf("posted %v, want %v; text = %s", body, want, text)
	}
	t.Setenv("AO_SESSION_ID", "ao-1")
	if text, isError := callTool(t, "subagent_start", map[string]any{"task": "review it", "sessionId": "ao-2"}); !isError {
		t.Fatalf("a session started one for another session: %s", text)
	}
}

func TestActToolIsRefusedOutsideASession(t *testing.T) {
	daemon := startFakeDaemon(t, nil)
	t.Setenv("AO_SESSION_ID", "")
	text, isError := callTool(t, "session_stop", map[string]any{"sessionId": "ao-2"})
	if !isError || len(daemon.seen()) != 0 {
		t.Fatalf("isError = %v, calls = %+v, text = %s", isError, daemon.seen(), text)
	}
}

func TestOwnSessionToolsNeedNoFullAccess(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"POST /api/v1/reports": fixed(200, `{"id":"rep-1"}`),
	})
	text, isError := callTool(t, "report", map[string]any{"state": "checkpoint", "note": "tests pass"})
	if isError {
		t.Fatalf("report failed: %s", text)
	}
	body := daemon.last(t, "POST", "/api/v1/reports").body
	if !strings.Contains(body, `"sessionId":"ao-1"`) || !strings.Contains(body, `"state":"checkpoint"`) || !strings.Contains(body, `"note":"tests pass"`) {
		t.Errorf("report body = %s", body)
	}
}

func TestReportToolSendsV2Fields(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"POST /api/v1/reports": fixed(200, `{"id":"rep-1"}`),
	})
	text, isError := callTool(t, "report", map[string]any{"state": "waiting", "note": "CI running", "waitingFor": "30m", "followUpId": "fu_1"})
	if isError {
		t.Fatalf("report failed: %s", text)
	}
	body := daemon.last(t, "POST", "/api/v1/reports").body
	for _, want := range []string{`"state":"waiting"`, `"waitingFor":"30m"`, `"followUpId":"fu_1"`} {
		if !strings.Contains(body, want) {
			t.Errorf("report body = %s, want %s", body, want)
		}
	}
}

func TestSessionSpawnMirrorsTheCLIRequest(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
		"GET /api/v1/sessions/ao-1":              fixed(200, `{"session":{"id":"ao-1","projectId":"proj"}}`),
		"POST /api/v1/sessions":                  fixed(200, `{"session":{"id":"ao-9","url":"https://orchestrator.inc/open/session/proj/ao-9?host=h_1","status":"working","provisionState":"provisioning","harness":"codex","effort":"high","modelPending":true,"prs":[]}}`),
	})
	text, isError := callTool(t, "session_spawn", map[string]any{"prompt": "fix the flaky test", "displayName": "Flaky test", "requestId": "req-1", "browserTemporary": true, "harness": "codex", "model": "model-1", "effort": "high"})
	if isError {
		t.Fatalf("session_spawn failed: %s", text)
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(daemon.last(t, "POST", "/api/v1/sessions").body), &body); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"prompt": "fix the flaky test", "projectId": "proj", "parentSessionId": "ao-1", "senderSessionId": "ao-1", "async": true,
		"displayName": "Flaky test", "displayNameExplicit": true, "clientRequestId": "req-1", "browserTemporary": true, "harness": "codex", "model": "model-1", "effort": "high",
	}
	for key, value := range want {
		if body[key] != value {
			t.Errorf("body[%q] = %v, want %v", key, body[key], value)
		}
	}
	if _, ok := body["approvalMode"]; ok {
		t.Errorf("spawn sent an approval mode: %v", body)
	}
	if !strings.Contains(text, `"id":"ao-9"`) || !strings.Contains(text, `"url":"https://orchestrator.inc/open/session/proj/ao-9?host=h_1"`) || strings.Contains(text, "prs") || !strings.Contains(text, `"effort":"high"`) || !strings.Contains(text, `"modelPending":true`) {
		t.Errorf("answer = %s", text)
	}
}

func TestSessionWaitReturnsWhenEverySessionStops(t *testing.T) {
	fastWait(t, time.Millisecond)
	reads := 0
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": func() (int, string) {
			reads++
			if reads < 3 {
				return 200, `{"session":{"id":"ao-2","provisionState":"ready","activity":{"state":"active"}}}`
			}
			return 200, `{"session":{"id":"ao-2","provisionState":"ready","status":"needs_input","activity":{"state":"waiting_input"}}}`
		},
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}})
	if isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, `"status":"needs_input"`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if reads != 4 {
		t.Errorf("reads = %d, want 4: two while it works, then two settled reads in a row", reads)
	}
}

func TestSessionWaitTimesOutWithoutStoppingTheSession(t *testing.T) {
	fastWait(t, 400*time.Millisecond)
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": fixed(200, `{"session":{"id":"ao-2","provisionState":"provisioning"}}`),
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "timeoutSec": 1})
	if isError || !strings.Contains(text, `"timedOut":true`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	for _, call := range daemon.seen() {
		if call.method != "GET" {
			t.Errorf("a timeout changed something: %+v", call)
		}
	}
}

func TestPendingToolsReadAndAnswerRequests(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
		"GET /api/v1/sessions/ao-2/conversation": fixed(200, `{"activities":[
			{"activityKind":"command","status":"completed","requestId":"r0"},
			{"activityKind":"approval","status":"pending","requestId":"r1","summary":"npm test","detail":{"decisions":[{"id":"allow_once"}]}},
			{"activityKind":"user_input","status":"resolved","requestId":"r2"}]}`),
		"POST /api/v1/sessions/ao-2/conversation/approvals/r1/resolve": fixed(204, ``),
		"POST /api/v1/sessions/ao-2/conversation/inputs/r3/resolve":    fixed(204, ``),
	})
	text, isError := callTool(t, "pending_list", map[string]any{"sessionId": "ao-2"})
	if isError || !strings.Contains(text, `"requestId":"r1"`) || !strings.Contains(text, "allow_once") || strings.Contains(text, "r0") || strings.Contains(text, "r2") {
		t.Fatalf("pending_list = %s", text)
	}
	if text, isError := callTool(t, "pending_respond", map[string]any{"sessionId": "ao-2", "requestId": "r1", "decisionId": "allow_once"}); isError {
		t.Fatalf("approval: %s", text)
	}
	if body := daemon.last(t, "POST", "/api/v1/sessions/ao-2/conversation/approvals/r1/resolve").body; body != `{"decisionId":"allow_once"}` {
		t.Errorf("approval body = %s", body)
	}
	if text, isError := callTool(t, "pending_respond", map[string]any{"sessionId": "ao-2", "requestId": "r3", "action": "accept", "content": map[string]any{"team": "platform"}}); isError {
		t.Fatalf("input: %s", text)
	}
	if body := daemon.last(t, "POST", "/api/v1/sessions/ao-2/conversation/inputs/r3/resolve").body; !strings.Contains(body, `"action":"accept"`) || !strings.Contains(body, `"team":"platform"`) {
		t.Errorf("input body = %s", body)
	}
}

func TestSessionPathDefaultsToThisSession(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/pr": fixed(200, `{"prs":[{"number":7,"title":"Fix","description":"long text","ci":{"state":"passing"}}]}`),
	})
	text, isError := callTool(t, "pr_status", nil)
	if isError || !strings.Contains(text, `"number":7`) || strings.Contains(text, "long text") {
		t.Fatalf("pr_status = %s", text)
	}
	daemon.last(t, "GET", "/api/v1/sessions/ao-1/pr")
}

func TestDaemonErrorsReachTheAgentAsToolErrors(t *testing.T) {
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/missing": fixed(404, `{"message":"session not found","code":"SESSION_NOT_FOUND","requestId":"req-9"}`),
	})
	text, isError := callTool(t, "session_get", map[string]any{"sessionId": "missing"})
	if !isError || !strings.Contains(text, "session not found") || !strings.Contains(text, "SESSION_NOT_FOUND") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
}

func TestCapabilitiesLeavesOutAccountDetails(t *testing.T) {
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/agents": fixed(200, `{"supported":[{"id":"devin"}],"installed":[{"id":"codex","label":"Codex","authStatus":"authorized","usageCount":3}]}`),
		"GET /api/v1/agents/accounts": fixed(200, `{"accounts":[{"id":"device-claude","provider":"claude","plan":"max","default":true,"signedIn":true,
			"email":"person@example.com","orgName":"Example","limits":{"windows":[1]}}]}`),
	})
	text, isError := callTool(t, "capabilities", nil)
	if isError || !strings.Contains(text, `"id":"codex"`) || !strings.Contains(text, `"plan":"max"`) {
		t.Fatalf("capabilities = %s", text)
	}
	for _, private := range []string{"person@example.com", "Example", "limits", "usageCount", "devin"} {
		if strings.Contains(text, private) {
			t.Errorf("capabilities shows %q: %s", private, text)
		}
	}
}

func TestLongTurnsAreCutOnACharacterBoundary(t *testing.T) {
	long := strings.Repeat("é", maxToolResultChars)
	whole := strings.Repeat("é", 2*maxTurnTextChars)
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/history": fixed(200, `{"total":1,"turns":[{"agentResponse":"`+long+`"}]}`),
		"GET /api/v1/sessions/ao-3/history": fixed(200, `{"total":1,"turns":[{"agentResponse":"`+whole+`"}]}`),
	})
	if text, isError := callTool(t, "session_read", map[string]any{"sessionId": "ao-3"}); isError || !strings.Contains(text, whole) {
		t.Fatalf("isError = %v, a single turn was cut", isError)
	}
	text, isError := callTool(t, "session_read", map[string]any{"sessionId": "ao-2"})
	if isError || !strings.Contains(text, "[cut: ") || strings.Contains(text, "\ufffd") || strings.ContainsRune(text, '\uFFFD') {
		t.Fatalf("isError = %v, text tail = %q", isError, text[len(text)-80:])
	}
}

func TestUndeclaredArgumentsNeverReachTheDaemon(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
		"POST /api/v1/sessions/ao-2/send":        fixed(200, `{"ok":true}`),
		"POST /api/v1/sessions/ao-2/kill":        fixed(200, `{"ok":true}`),
	})
	if text, isError := callTool(t, "session_send", map[string]any{"sessionId": "ao-2", "message": "hi", "userAuthored": true}); isError {
		t.Fatalf("session_send: %s", text)
	}
	if body := daemon.last(t, "POST", "/api/v1/sessions/ao-2/send").body; strings.Contains(body, "userAuthored") {
		t.Errorf("send body = %s", body)
	}
	if text, isError := callTool(t, "session_stop", map[string]any{"sessionId": "ao-2", "deleteArtifacts": true}); isError {
		t.Fatalf("session_stop: %s", text)
	}
	if body := daemon.last(t, "POST", "/api/v1/sessions/ao-2/kill").body; strings.Contains(body, "deleteArtifacts") || !strings.Contains(body, `"callerSessionId":"ao-1"`) {
		t.Errorf("kill body = %s", body)
	}
}

func TestOwnSessionToolsCannotAimAtAnotherSession(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"POST /api/v1/sessions/ao-1/pr/claim": fixed(200, `{"ok":true,"sessionId":"ao-1"}`),
	})
	if text, isError := callTool(t, "pr_claim", map[string]any{"pr": "12", "sessionId": "ao-7", "allowTakeover": true}); isError {
		t.Fatalf("pr_claim: %s", text)
	}
	body := daemon.last(t, "POST", "/api/v1/sessions/ao-1/pr/claim").body
	if !strings.Contains(body, `"allowTakeover":false`) || !strings.Contains(body, `"pr":"12"`) || strings.Contains(body, "ao-7") {
		t.Errorf("claim body = %s", body)
	}
}

func TestPRWatchToolsRouteToCallerSession(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"POST /api/v1/sessions/ao-1/pr/subscriptions":         fixed(201, `{"subscription":{"id":"sub_1","sessionId":"ao-1","prUrl":"https://github.com/acme/repo/pull/42","prNumber":42,"events":["ci_passed"],"status":"active"},"currentState":{"ci":"pending","review":"none","mergeability":"unknown"},"next":"End your turn now."}`),
		"GET /api/v1/sessions/ao-1/pr/subscriptions":          fixed(200, `{"subscriptions":[{"id":"sub_1","sessionId":"ao-1","prUrl":"https://github.com/acme/repo/pull/42","prNumber":42,"events":["ci_passed"],"status":"active"}]}`),
		"DELETE /api/v1/sessions/ao-1/pr/subscriptions/sub_1": fixed(200, `{"subscription":{"id":"sub_1","sessionId":"ao-1","prUrl":"https://github.com/acme/repo/pull/42","prNumber":42,"events":["ci_passed"],"status":"canceled"}}`),
	})
	text, isError := callTool(t, "pr_watch", map[string]any{"events": []string{"ci_passed"}, "note": "Report green CI"})
	if isError || !strings.Contains(text, `"sub_1"`) {
		t.Fatalf("pr_watch: isError=%v text=%s", isError, text)
	}
	if body := daemon.last(t, "POST", "/api/v1/sessions/ao-1/pr/subscriptions").body; !strings.Contains(body, `"ci_passed"`) || !strings.Contains(body, `"Report green CI"`) {
		t.Fatalf("pr_watch body = %s", body)
	}
	if text, isError = callTool(t, "pr_watch_list", map[string]any{"all": true}); isError || !strings.Contains(text, `"sub_1"`) {
		t.Fatalf("pr_watch_list: isError=%v text=%s", isError, text)
	}
	if text, isError = callTool(t, "pr_watch_cancel", map[string]any{"subscriptionId": "sub_1"}); isError || !strings.Contains(text, `"canceled"`) {
		t.Fatalf("pr_watch_cancel: isError=%v text=%s", isError, text)
	}
}

func TestABlankOrWrongTypedSessionNeverFallsBackToThisSession(t *testing.T) {
	for name, id := range map[string]any{"number": 457, "blank": " "} {
		t.Run(name, func(t *testing.T) {
			daemon := startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
				"POST /api/v1/sessions/ao-1/kill":        fixed(200, `{"ok":true}`),
			})
			text, isError := callTool(t, "session_stop", map[string]any{"sessionId": id})
			if !isError || len(daemon.seen()) != 0 {
				t.Fatalf("isError = %v, calls = %+v, text = %s", isError, daemon.seen(), text)
			}
		})
	}
}

func TestActToolIsRefusedInPlanMode(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, `{"settings":{"approvalMode":"bypass-permissions","planMode":true}}`),
	})
	text, isError := callTool(t, "session_spawn", map[string]any{"prompt": "do it"})
	if !isError || !strings.Contains(text, "plan mode") || len(daemon.seen()) != 1 {
		t.Fatalf("isError = %v, calls = %+v, text = %s", isError, daemon.seen(), text)
	}
}

func TestSessionWaitHoldsForASessionThatHasNotStartedWorking(t *testing.T) {
	fastWait(t, 50*time.Millisecond)
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": fixed(200, `{"session":{"id":"ao-2","provisionState":"ready","activity":{"state":"idle"}}}`),
	})
	started := time.Now()
	if text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}}); isError || !strings.Contains(text, `"timedOut":false`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if waited := time.Since(started); waited < quietNeverWorked {
		t.Errorf("returned after %s, want at least %s quiet for a session never seen working", waited, quietNeverWorked)
	}
}

func TestSessionWaitReportsAnUnreadableSessionAndKeepsTheOthers(t *testing.T) {
	fastWait(t, time.Millisecond)
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": fixed(200, `{"session":{"id":"ao-2","isTerminated":true}}`),
		"GET /api/v1/sessions/gone": fixed(404, `{"message":"session not found","code":"SESSION_NOT_FOUND"}`),
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2", "gone"}})
	if isError || !strings.Contains(text, `"id":"ao-2"`) || !strings.Contains(text, `"id":"gone"`) || !strings.Contains(text, "session not found") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
}

func TestReviewTriggerSendsWhatTheCLISends(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation":     fixed(200, bypassConversation),
		"POST /api/v1/sessions/ao-2/reviews/trigger": fixed(200, `{"created":true}`),
	})
	if text, isError := callTool(t, "review_trigger", map[string]any{"sessionId": "ao-2"}); isError {
		t.Fatalf("review_trigger: %s", text)
	}
	body := daemon.last(t, "POST", "/api/v1/sessions/ao-2/reviews/trigger").body
	for _, want := range []string{`"rejectReviewedHead":true`, `"enableAutoInject":true`, `"requesterSessionId":"ao-1"`, `"source":"agent"`} {
		if !strings.Contains(body, want) {
			t.Errorf("trigger body lacks %s: %s", want, body)
		}
	}
}

func TestSessionRestoreResumesAnAgentThatExitedLikeTheCLI(t *testing.T) {
	for _, tc := range []struct {
		name, session, want string
	}{
		{"agent exited", `{"isTerminated":false,"provisionState":"ready","activity":{"state":"exited"}}`, "/resume-agent"},
		{"start failed", `{"isTerminated":false,"provisionState":"failed","activity":{"state":"idle"}}`, "/resume-agent"},
		{"terminated", `{"isTerminated":true,"provisionState":"ready","activity":{"state":"exited"}}`, "/restore"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			daemon := startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-1/conversation":  fixed(200, bypassConversation),
				"GET /api/v1/sessions/ao-2":               fixed(200, `{"session":`+tc.session+`}`),
				"POST /api/v1/sessions/ao-2/resume-agent": fixed(200, `{"ok":true,"sessionId":"ao-2","resumeMode":"native","session":{"id":"ao-2","status":"working"}}`),
				"POST /api/v1/sessions/ao-2/restore":      fixed(200, `{"ok":true,"sessionId":"ao-2","restoreMode":"native","session":{"id":"ao-2","status":"working"}}`),
			})
			text, isError := callTool(t, "session_restore", map[string]any{"sessionId": "ao-2"})
			if isError {
				t.Fatalf("session_restore: %s", text)
			}
			var posts []string
			for _, call := range daemon.seen() {
				if call.method == http.MethodPost {
					posts = append(posts, call.path)
				}
			}
			if len(posts) != 1 || posts[0] != "/api/v1/sessions/ao-2"+tc.want {
				t.Fatalf("posts = %v, want only %s", posts, tc.want)
			}
			if !strings.Contains(text, `"restoreMode":"native"`) || !strings.Contains(text, `"status":"working"`) {
				t.Fatalf("result = %s", text)
			}
		})
	}
}

func TestSessionRestoreNeedsAcknowledgement(t *testing.T) {
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
		"GET /api/v1/sessions/ao-2":              fixed(200, `{"session":{"id":"ao-2","isTerminated":true}}`),
		"POST /api/v1/sessions/ao-2/restore":     fixed(200, `{"ok":false,"sessionId":"ao-2","session":{"id":"ao-2"}}`),
	})
	if text, isError := callTool(t, "session_restore", map[string]any{"sessionId": "ao-2"}); !isError || !strings.Contains(text, "session_get") {
		t.Fatalf("error=%v text=%s", isError, text)
	}
}

func TestSessionRestoreWaitsForARetriedStart(t *testing.T) {
	for _, tc := range []struct {
		name, settled, want string
		wantError           bool
	}{
		{"start succeeds", `{"id":"ao-2","isTerminated":false,"provisionState":"ready","status":"idle","activity":{"state":"idle"}}`, `"provisionState":"ready"`, false},
		{"start fails again", `{"id":"ao-2","isTerminated":false,"provisionState":"failed","provisionError":"worktree setup failed"}`, "session ao-2 failed to start: worktree setup failed", true},
		{"wrong session", `{"id":"ao-3","provisionState":"ready"}`, "session_get", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var reads atomic.Int32
			daemon := startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
				"GET /api/v1/sessions/ao-2": func() (int, string) {
					if reads.Add(1) == 1 {
						return 200, `{"session":{"isTerminated":false,"provisionState":"failed","activity":{"state":"idle"}}}`
					}
					return 200, `{"session":` + tc.settled + `}`
				},
				"POST /api/v1/sessions/ao-2/resume-agent": fixed(200, `{"ok":true,"sessionId":"ao-2","resumeMode":"fresh","session":{"id":"ao-2","provisionState":"provisioning"}}`),
			})
			text, isError := callTool(t, "session_restore", map[string]any{"sessionId": "ao-2"})
			if isError != tc.wantError || !strings.Contains(text, tc.want) {
				t.Fatalf("isError = %v, result = %s", isError, text)
			}
			if reads.Load() < 2 {
				t.Fatalf("session reads = %d, want a re-read after the retried start: %+v", reads.Load(), daemon.seen())
			}
		})
	}
}

func TestSessionWaitHoldsWhileAChatTurnIsQueuedOrRunning(t *testing.T) {
	fastWait(t, time.Millisecond)
	turns := 0
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": fixed(200, `{"session":{"id":"ao-2","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`),
		"GET /api/v1/sessions/ao-2/conversation": func() (int, string) {
			turns++
			switch {
			case turns <= 2:
				return 200, `{"turns":[{"state":"queued"}]}`
			case turns <= 4:
				return 200, `{"turns":[{"state":"completed"},{"state":"running"}]}`
			}
			return 200, `{"turns":[{"state":"completed"},{"state":"completed"}]}`
		},
	})
	if text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2", "ao-2"}}); isError || !strings.Contains(text, `"timedOut":false`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if turns != 6 {
		t.Errorf("conversation reads = %d, want 6: four with a turn in flight, then two quiet", turns)
	}
	if got := daemon.last(t, "GET", "/api/v1/sessions/ao-2/conversation").query; got != "limit=1" {
		t.Errorf("conversation query = %q", got)
	}
}

func TestSessionWaitKeepsWaitingThroughADaemonError(t *testing.T) {
	fastWait(t, time.Millisecond)
	reads := 0
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": func() (int, string) {
			reads++
			if reads <= 3 {
				return 500, `{"message":"database is busy","code":"INTERNAL"}`
			}
			return 200, `{"session":{"id":"ao-2","isTerminated":true}}`
		},
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}})
	if isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, `"isTerminated":true`) || strings.Contains(text, "database is busy") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if reads != 5 {
		t.Errorf("reads = %d, want 5", reads)
	}
}

func TestSessionWaitDoesNotBlockOtherRequestsAndCanBeCancelled(t *testing.T) {
	fastWait(t, 5*time.Millisecond)
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": fixed(200, `{"session":{"id":"ao-2","provisionState":"provisioning"}}`),
	})
	polledWhileOpen := func() bool {
		before := len(daemon.seen())
		time.Sleep(200 * time.Millisecond)
		return len(daemon.seen()) > before
	}
	replies := runMCPOpenThen(t, 1, func() {
		if !polledWhileOpen() {
			t.Error("the wait is not polling while the ping was answered")
		}
	},
		mcpCall("session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "timeoutSec": 110}),
		`{"jsonrpc":"2.0","id":8,"method":"ping"}`,
	)
	if len(replies) != 1 || string(replies[0].ID) != "8" {
		t.Fatalf("replies = %+v; a running wait must not hold a ping back", replies)
	}

	// The SDK still answers a cancelled call (with the wait's last result, or
	// an error if it never started); the client ignores that answer (MCP spec,
	// cancellation). The point is that the wait stops.
	replies = runMCPOpenThen(t, 3, func() {
		if polledWhileOpen() {
			t.Error("the wait still polls the daemon after notifications/cancelled, with stdin open")
		}
	},
		mcpCall("session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "timeoutSec": 110}),
		`{"jsonrpc":"2.0","id":8,"method":"ping"}`,
		`{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}`,
		`{"jsonrpc":"2.0","id":9,"method":"ping"}`,
	)
	byID := map[string]mcpReply{}
	for _, reply := range replies {
		byID[string(reply.ID)] = reply
	}
	if len(byID) != 3 || byID["8"].Error != nil || byID["9"].Error != nil {
		t.Fatalf("replies = %+v; want both pings answered and the cancelled wait to end", replies)
	}
}

func TestArgumentsAreCheckedAgainstTheirDeclaredTypes(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
		"GET /api/v1/sessions/ao-1":              fixed(200, `{"session":{"id":"ao-1","projectId":"proj"}}`),
		"POST /api/v1/sessions":                  fixed(200, `{"session":{"id":"ao-9"}}`),
	})
	if text, isError := callTool(t, "session_read", map[string]any{"sessionId": "ao-2", "limit": "20"}); !isError || !strings.Contains(text, "limit must be of type integer") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if len(daemon.seen()) != 0 {
		t.Fatalf("a refused call reached the daemon: %+v", daemon.seen())
	}
	if text, isError := callTool(t, "session_spawn", map[string]any{"prompt": "fix it", "model": "", "branch": " "}); isError {
		t.Fatalf("blank optional strings were refused: %s", text)
	}
	if body := daemon.last(t, "POST", "/api/v1/sessions").body; strings.Contains(body, "model") || strings.Contains(body, "branch") {
		t.Errorf("spawn body = %s", body)
	}
}

func TestManyTurnsStayValidJSON(t *testing.T) {
	turn := `{"userRequest":"` + strings.Repeat("q", 5000) + `","agentResponse":"` + strings.Repeat("a", 5000) + `"}`
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/history": fixed(200, `{"total":20,"turns":[`+strings.Repeat(turn+",", 19)+turn+`]}`),
	})
	text, isError := callTool(t, "session_read", map[string]any{"sessionId": "ao-2", "limit": 20})
	var history struct {
		Total int
		Turns []map[string]string
	}
	if err := json.Unmarshal([]byte(text), &history); isError || err != nil || history.Total != 20 || len(history.Turns) != 20 {
		t.Fatalf("isError = %v, err = %v, total = %d, turns = %d, bytes = %d", isError, err, history.Total, len(history.Turns), len(text))
	}
}

func TestSessionWaitReturnsForAChatSessionThatNeedsInput(t *testing.T) {
	fastWait(t, time.Millisecond)
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2":              fixed(200, `{"session":{"id":"ao-2","mode":"chat","status":"needs_input","provisionState":"ready","activity":{"state":"waiting_input"}}}`),
		"GET /api/v1/sessions/ao-2/conversation": fixed(200, `{"turns":[{"state":"running"}]}`),
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}})
	if isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, `"status":"needs_input"`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if got := daemon.reads("/api/v1/sessions/ao-2"); got != 2 {
		t.Errorf("reads = %d, want 2", got)
	}
}

func TestSessionWaitDoesNotTrustAFailedTurnRead(t *testing.T) {
	fastWait(t, time.Millisecond)
	reads := 0
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": fixed(200, `{"session":{"id":"ao-2","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`),
		"GET /api/v1/sessions/ao-2/conversation": func() (int, string) {
			reads++
			if reads <= 6 {
				return 500, `{"message":"database is busy","code":"INTERNAL"}`
			}
			return 200, `{"turns":[{"state":"completed"}]}`
		},
	})
	if text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}}); isError || !strings.Contains(text, `"timedOut":false`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if reads != 8 {
		t.Errorf("turn reads = %d, want 8: six failed reads must not count as quiet", reads)
	}
}

func TestSessionWaitRefusesToWaitForItself(t *testing.T) {
	daemon := startFakeDaemon(t, nil)
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2", "ao-1"}})
	if !isError || !strings.Contains(text, "this session") || len(daemon.seen()) != 0 {
		t.Fatalf("isError = %v, calls = %+v, text = %s", isError, daemon.seen(), text)
	}
}

func TestActToolIsRefusedWhenTheCallerHasNoConversation(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"POST /api/v1/sessions/ao-2/kill": fixed(200, `{"ok":true}`),
	})
	t.Setenv("AO_SESSION_ID", "btw-launch-side")
	text, isError := callTool(t, "session_stop", map[string]any{"sessionId": "ao-2"})
	if !isError || !strings.Contains(text, "permission mode") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	for _, call := range daemon.seen() {
		if call.method == "POST" {
			t.Errorf("a side chat stopped a session: %+v", call)
		}
	}
}

func TestSessionWaitReturnsForAChatSessionThatCannotWork(t *testing.T) {
	fastWait(t, time.Millisecond)
	for name, session := range map[string]string{
		"failed to start": `{"id":"ao-2","mode":"chat","provisionState":"failed","activity":{"state":"idle"}}`,
		"agent exited":    `{"id":"ao-2","mode":"chat","provisionState":"ready","activity":{"state":"exited"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-2":              fixed(200, `{"session":`+session+`}`),
				"GET /api/v1/sessions/ao-2/conversation": fixed(200, `{"turns":[{"state":"queued"}]}`),
			})
			if text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "timeoutSec": 5}); isError || !strings.Contains(text, `"timedOut":false`) {
				t.Fatalf("isError = %v, text = %s", isError, text)
			}
		})
	}
}

func TestSessionWaitTreatsABare404AsAMissingSession(t *testing.T) {
	fastWait(t, time.Millisecond)
	startFakeDaemon(t, map[string]func() (int, string){"GET /api/v1/sessions/gone": fixed(404, ``)})
	if text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"gone"}, "timeoutSec": 5}); isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, "HTTP 404") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
}

func TestToolsForAnotherSessionRefuseThisSession(t *testing.T) {
	for _, tool := range []string{"session_stop", "session_send", "session_interrupt", "session_restore", "session_switch", "pending_respond"} {
		t.Run(tool, func(t *testing.T) {
			daemon := startFakeDaemon(t, nil)
			text, isError := callTool(t, tool, map[string]any{"sessionId": "ao-1", "message": "m", "harness": "codex", "requestId": "r", "decisionId": "d"})
			if !isError || !strings.Contains(text, "this session") || len(daemon.seen()) != 0 {
				t.Fatalf("isError = %v, calls = %+v, text = %s", isError, daemon.seen(), text)
			}
		})
	}
}

func TestAPaddedOwnIdNeverReachesThisSession(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
		"POST /api/v1/sessions/ao-1/kill":        fixed(200, `{"ok":true}`),
	})
	text, isError := callTool(t, "session_stop", map[string]any{"sessionId": "ao-1 "})
	if !isError {
		t.Fatalf("a padded own id was accepted: %s", text)
	}
	for _, call := range daemon.seen() {
		if call.path == "/api/v1/sessions/ao-1/kill" {
			t.Errorf("the calling session was stopped: %+v", call)
		}
	}
}

func TestArgumentsMustBeInRange(t *testing.T) {
	daemon := startFakeDaemon(t, nil)
	for tool, args := range map[string]map[string]any{
		"session_read": {"sessionId": "ao-2", "limit": 1e30},
		"session_list": {"kind": "reviewer"},
		"session_wait": {"sessionIds": []string{"ao-2"}, "timeoutSec": 0},
	} {
		if text, isError := callTool(t, tool, args); !isError || !strings.Contains(text, "must be") {
			t.Errorf("%s %v: isError = %v, text = %s", tool, args, isError, text)
		}
	}
	if len(daemon.seen()) != 0 {
		t.Errorf("an out-of-range call reached the daemon: %+v", daemon.seen())
	}
}

func TestMarkupHeavyTurnsStayValidJSON(t *testing.T) {
	heavy := strings.Repeat(`<a href=\"x\">&</a>\n`, 2000)
	turn := `{"userRequest":"` + heavy + `","agentResponse":"` + heavy + `"}`
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/history": fixed(200, `{"total":5,"turns":[`+strings.Repeat(turn+",", 4)+turn+`]}`),
	})
	text, isError := callTool(t, "session_read", map[string]any{"sessionId": "ao-2", "limit": 5})
	var history struct{ Turns []map[string]string }
	if err := json.Unmarshal([]byte(text), &history); isError || err != nil || len(history.Turns) != 5 {
		t.Fatalf("isError = %v, err = %v, turns = %d, bytes = %d", isError, err, len(history.Turns), len(text))
	}
}

func TestSessionWaitHoldsWhileTheDaemonStillChecksASession(t *testing.T) {
	fastWait(t, 50*time.Millisecond)
	reads := 0
	var ready time.Time
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2": func() (int, string) {
			reads++
			if reads <= 4 {
				return 200, `{"session":{"id":"ao-2","provisionState":"ready","statusReadiness":"checking","activity":{"state":"idle"}}}`
			}
			if reads == 5 {
				ready = time.Now()
			}
			return 200, `{"session":{"id":"ao-2","provisionState":"ready","statusReadiness":"ready","activity":{"state":"idle"}}}`
		},
	})
	if text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}}); isError || !strings.Contains(text, `"timedOut":false`) || strings.Contains(text, "checking") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if quiet := time.Since(ready); ready.IsZero() || quiet < quietNeverWorked {
		t.Errorf("returned %s after the first ready read, want at least %s: reads while the daemon checks must not count as quiet", quiet, quietNeverWorked)
	}
}

func TestSessionWaitRefusesAnIdThatIsNotAString(t *testing.T) {
	daemon := startFakeDaemon(t, nil)
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []any{"ao-2", 7}})
	if !isError || !strings.Contains(text, "sessionIds") || len(daemon.seen()) != 0 {
		t.Fatalf("isError = %v, calls = %+v, text = %s", isError, daemon.seen(), text)
	}
}

func TestOnlyToolsThatStopOrOverwriteAreMarkedDestructive(t *testing.T) {
	want := map[string]bool{"session_stop": true, "session_interrupt": true, "review_cancel": true, "automation_update": true}
	for _, tool := range catalog {
		hint := *tool.definition().Annotations.DestructiveHint
		if hint != want[tool.name] {
			t.Errorf("%s destructiveHint = %v, want %v", tool.name, hint, want[tool.name])
		}
	}
}

func TestATurnThatGrowsWhenEncodedStillFitsAsValidJSON(t *testing.T) {
	control := strings.Repeat(`\u0001`, maxTurnTextChars)
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/history": fixed(200, `{"total":1,"turns":[{"userRequest":"`+control+`","agentResponse":"`+control+`"}]}`),
	})
	text, isError := callTool(t, "session_read", map[string]any{"sessionId": "ao-2", "limit": 1})
	var history struct{ Turns []map[string]string }
	if err := json.Unmarshal([]byte(text), &history); isError || err != nil || len(history.Turns) != 1 || len(text) > maxToolResultChars {
		t.Fatalf("isError = %v, err = %v, turns = %d, bytes = %d", isError, err, len(history.Turns), len(text))
	}
}

func TestSessionWaitWakesOnASessionChangeBeforeTheFallback(t *testing.T) {
	fastWait(t, time.Hour)
	quietAfterWork = time.Millisecond
	saved := waitStreamFallback
	waitStreamFallback = time.Hour
	t.Cleanup(func() { waitStreamFallback = saved })
	var mu sync.Mutex
	reads, query := 0, ""
	changed := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/events":
			mu.Lock()
			query = r.URL.RawQuery
			mu.Unlock()
			w.Header().Set("Content-Type", "text/event-stream")
			w.(http.Flusher).Flush()
			select {
			case <-changed:
				_, _ = io.WriteString(w, "id: 9\nevent: session_updated\ndata: {\"seq\":9,\"sessionId\":\"ao-2\",\"type\":\"session_updated\",\"payload\":{\"activity\":\"waiting_input\",\"provisionState\":\"ready\"}}\n\n")
				w.(http.Flusher).Flush()
			case <-r.Context().Done():
			}
			<-r.Context().Done()
		case "/api/v1/sessions/ao-2":
			mu.Lock()
			reads++
			first := reads == 1
			mu.Unlock()
			state := "waiting_input"
			if first {
				state = "active"
				time.AfterFunc(50*time.Millisecond, func() { close(changed) })
			}
			_, _ = io.WriteString(w, `{"session":{"id":"ao-2","provisionState":"ready","activity":{"state":"`+state+`"}}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, setConfigEnv(t), srv)
	t.Setenv("AO_SESSION_ID", "ao-1")
	t.Setenv("AO_TOKEN", "")
	t.Setenv("AO_SHELL_TERMINAL", "")

	started := time.Now()
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}})
	if isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, `"activity":"waiting_input"`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	mu.Lock()
	defer mu.Unlock()
	if elapsed := time.Since(started); elapsed > 10*time.Second || reads != 3 || query != "after=latest" {
		t.Errorf("returned after %s with %d reads (stream query %q); want it woken by the change, not the hour-long fallback", elapsed, reads, query)
	}
}

func TestSessionWaitDoesNotLetAStalledStreamUseTheQuietWindow(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/events":
			<-r.Context().Done()
		case "/api/v1/sessions/ao-2":
			_, _ = io.WriteString(w, `{"session":{"id":"ao-2","provisionState":"ready","activity":{"state":"blocked"}}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, setConfigEnv(t), srv)
	t.Setenv("AO_SESSION_ID", "ao-1")
	t.Setenv("AO_TOKEN", "")
	t.Setenv("AO_SHELL_TERMINAL", "")

	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "timeoutSec": 3})
	if isError || !strings.Contains(text, `"timedOut":false`) {
		t.Fatalf("isError = %v, text = %s: a stream that never answers must leave the 2 s quiet window inside a 3 s wait", isError, text)
	}
}

func TestSessionWaitRechecksWhatTheStreamDoesNotReportAtThePollInterval(t *testing.T) {
	fastWait(t, 200*time.Millisecond)
	saved := waitStreamFallback
	waitStreamFallback = time.Hour
	t.Cleanup(func() { waitStreamFallback = saved })
	const chat = `{"id":"ao-2","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}`
	for name, c := range map[string]struct{ first, then, turn string }{
		"a failed read":      {"", `{"id":"ao-2","isTerminated":true,"activity":{"state":"exited"}}`, ""},
		"a status check":     {`{"id":"ao-2","provisionState":"ready","statusReadiness":"checking","activity":{"state":"idle"}}`, `{"id":"ao-2","provisionState":"ready","statusReadiness":"ready","activity":{"state":"waiting_input"}}`, ""},
		"a queued chat turn": {chat, chat, "queued"},
	} {
		t.Run(name, func(t *testing.T) {
			var mu sync.Mutex
			reads, turns := 0, 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v1/events":
					w.Header().Set("Content-Type", "text/event-stream")
					w.(http.Flusher).Flush()
					<-r.Context().Done()
				case "/api/v1/sessions/ao-2":
					mu.Lock()
					reads++
					body := c.then
					if reads == 1 {
						body = c.first
					}
					mu.Unlock()
					if body == "" {
						http.Error(w, `{"error":"internal"}`, http.StatusInternalServerError)
						return
					}
					_, _ = io.WriteString(w, `{"session":`+body+`}`)
				case "/api/v1/sessions/ao-2/conversation":
					mu.Lock()
					turns++
					state := "cancelled"
					if turns == 1 {
						state = c.turn
					}
					mu.Unlock()
					_, _ = io.WriteString(w, `{"turns":[{"state":"`+state+`"}]}`)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, setConfigEnv(t), srv)
			t.Setenv("AO_SESSION_ID", "ao-1")
			t.Setenv("AO_TOKEN", "")
			t.Setenv("AO_SHELL_TERMINAL", "")

			text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "timeoutSec": 5})
			if isError || !strings.Contains(text, `"timedOut":false`) {
				t.Fatalf("isError = %v, text = %s: the stream does not report this, so the wait must re-check it at the poll interval", isError, text)
			}
		})
	}
}

func TestProjectInstructionsGetDefaultsToCallerProject(t *testing.T) {
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1":   fixed(200, `{"session":{"id":"ao-1","projectId":"proj-1"}}`),
		"GET /api/v1/projects/proj-1": fixed(200, `{"status":"ok","project":{"id":"proj-1","config":{"agentRules":"Skip local checks.","orchestratorRules":"Keep PRs small."}}}`),
	})
	text, isError := callTool(t, "project_instructions_get", nil)
	if isError {
		t.Fatalf("unexpected error: %s", text)
	}
	var got map[string]string
	if err := json.Unmarshal([]byte(text), &got); err != nil {
		t.Fatalf("unmarshal: %v (%s)", err, text)
	}
	if got["projectId"] != "proj-1" || got["workerInstructions"] != "Skip local checks." || got["orchestratorInstructions"] != "Keep PRs small." {
		t.Fatalf("got = %+v", got)
	}
}

func TestProjectInstructionsUpdatePatchesAtomicallyAndSupportsClearing(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation":     fixed(200, bypassConversation),
		"GET /api/v1/sessions/ao-1":                  fixed(200, `{"session":{"id":"ao-1","projectId":"proj-1"}}`),
		"PATCH /api/v1/projects/proj-1/instructions": fixed(200, `{"project":{"id":"proj-1","config":{"agentRules":"Never run local tests.","agentRulesFile":"docs/rules.md","env":{"KEEP":"1"},"autoReview":true}}}`),
	})

	text, isError := callTool(t, "project_instructions_update", map[string]any{
		"workerInstructions":       "Never run local tests.",
		"orchestratorInstructions": "",
	})
	if isError {
		t.Fatalf("unexpected error: %s", text)
	}
	patch := daemon.last(t, http.MethodPatch, "/api/v1/projects/proj-1/instructions")
	var sent map[string]any
	if err := json.Unmarshal([]byte(patch.body), &sent); err != nil {
		t.Fatalf("unmarshal patch body: %v (%s)", err, patch.body)
	}
	if sent["agentRules"] != "Never run local tests." {
		t.Errorf("agentRules = %v, want updated text", sent["agentRules"])
	}
	if got, exists := sent["orchestratorRules"]; !exists || got != "" {
		t.Errorf("orchestratorRules = %v (exists=%v), want explicit empty string to clear", got, exists)
	}
	for _, call := range daemon.seen() {
		if call.method == http.MethodPut || (call.method == http.MethodGet && call.path == "/api/v1/projects/proj-1") {
			t.Errorf("update must patch atomically without read-modify-write: %+v", call)
		}
	}
	if !strings.Contains(text, `"workerInstructions":"Never run local tests."`) || !strings.Contains(text, `"orchestratorInstructions":""`) {
		t.Fatalf("reply = %s", text)
	}
}

func TestProjectInstructionsUpdateOmitsUnprovidedField(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation":     fixed(200, bypassConversation),
		"PATCH /api/v1/projects/proj-1/instructions": fixed(200, `{"project":{"id":"proj-1","config":{"agentRules":"Keep it small.","orchestratorRules":"Existing orch rule."}}}`),
	})

	text, isError := callTool(t, "project_instructions_update", map[string]any{
		"projectId":          "proj-1",
		"workerInstructions": "Keep it small.",
	})
	if isError {
		t.Fatalf("unexpected error: %s", text)
	}
	patch := daemon.last(t, http.MethodPatch, "/api/v1/projects/proj-1/instructions")
	var sent map[string]any
	if err := json.Unmarshal([]byte(patch.body), &sent); err != nil {
		t.Fatalf("unmarshal patch body: %v (%s)", err, patch.body)
	}
	if sent["agentRules"] != "Keep it small." {
		t.Errorf("agentRules = %v, want updated text", sent["agentRules"])
	}
	if _, exists := sent["orchestratorRules"]; exists {
		t.Errorf("unprovided orchestratorRules must be omitted from PATCH body: %+v", sent)
	}
	if !strings.Contains(text, `"orchestratorInstructions":"Existing orch rule."`) {
		t.Fatalf("reply = %s", text)
	}
}

func TestProjectInstructionsUpdateRequiresAtLeastOneFieldAndFullAccess(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
	})
	if text, isError := callTool(t, "project_instructions_update", map[string]any{}); !isError || !strings.Contains(text, "workerInstructions") {
		t.Fatalf("empty update: isError=%v text=%s", isError, text)
	}
	daemon.routes["GET /api/v1/sessions/ao-1/conversation"] = fixed(200, `{"settings":{"approvalMode":"auto"}}`)
	if text, isError := callTool(t, "project_instructions_update", map[string]any{"workerInstructions": "x"}); !isError || !strings.Contains(text, "full access") {
		t.Fatalf("non-bypass update: isError=%v text=%s", isError, text)
	}
}

func TestProjectInstructionsGetRefusesDegradedProject(t *testing.T) {
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/projects/proj-1": fixed(200, `{"status":"degraded","project":{"id":"proj-1","resolveError":"path missing"}}`),
	})
	if text, isError := callTool(t, "project_instructions_get", map[string]any{"projectId": "proj-1"}); !isError || !strings.Contains(text, "degraded") || !strings.Contains(text, "path missing") {
		t.Fatalf("degraded get: isError=%v text=%s", isError, text)
	}
}

// The agent asks to move only its own session, and hears that the user decides.
func TestSessionMoveAsksForTheCallersOwnSession(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"POST /api/v1/sessions/ao-1/move-request": fixed(200, `{"request":{"host":"MacBook B","at":"2026-12-08T00:00:00Z"}}`),
	})
	text, isError := callTool(t, "session_move", map[string]any{"host": "MacBook B", "reason": "Leaving for the day", "sessionId": "ao-7"})
	if isError || !strings.Contains(text, `"proposed"`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if body := daemon.last(t, "POST", "/api/v1/sessions/ao-1/move-request").body; !strings.Contains(body, `"host":"MacBook B"`) || strings.Contains(body, "ao-7") {
		t.Errorf("request body = %s", body)
	}
}

func TestOutsideASessionTheSessionOnlyToolsAreNotListed(t *testing.T) {
	for name, tc := range map[string]struct {
		session, token string
		shell          bool
		hidden, listed []string
	}{
		"agent token": {token: "aoa_test",
			hidden: []string{"html_preview", "html_render", "media_post", "session_rename", "session_move", "pr_claim", "pr_watch", "pr_watch_list", "pr_watch_cancel", "report", "connector_list", "connector_propose"},
			listed: []string{"session_list", "session_spawn", "session_send", "call"}},
		"terminal tab of a chat": {session: "aa-47", shell: true,
			hidden: []string{"session_rename", "session_move", "pr_claim", "pr_watch", "pr_watch_list", "pr_watch_cancel", "report", "connector_propose"},
			listed: []string{"html_preview", "html_render", "media_post", "connector_list", "session_list"}},
		"no session and no token": {
			hidden: []string{"html_render", "media_post", "session_rename", "session_move", "pr_watch", "pr_watch_list", "pr_watch_cancel", "report", "connector_propose"},
			listed: []string{"connector_list", "session_list"}},
	} {
		t.Run(name, func(t *testing.T) {
			setConfigEnv(t)
			t.Setenv("AO_SESSION_ID", tc.session)
			t.Setenv("AO_TOKEN", tc.token)
			if tc.shell {
				t.Setenv("AO_SHELL_TERMINAL", "1")
			}
			listed := map[string]bool{}
			for _, tool := range runMCP(t, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)[0].Result.Tools {
				listed[tool.Name] = true
			}
			for _, name := range tc.hidden {
				if listed[name] {
					t.Errorf("%s is listed", name)
				}
			}
			for _, name := range tc.listed {
				if !listed[name] {
					t.Errorf("%s is not listed", name)
				}
			}
		})
	}
}

func TestSessionSearchKeepsWhatAnAgentNeeds(t *testing.T) {
	coverage := `{"state":"ready","indexedSources":3,"unsupportedSources":0,"unavailableSources":0}`
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/search/sessions": func() (int, string) {
			return 200, `{"query":"calc","total":1,"limit":20,"sort":"relevance","group":"session","coverage":` + coverage + `,"results":[{"sessionId":"ao-7","sessionName":"Add divide","projectId":"proj",` +
				`"harness":"codex","sessionState":"terminated","snippet":"…divide…","createdAt":"2026-12-05T23:11:51Z","messageId":"m1","seq":13,` +
				`"rank":-1.1,"highlights":[{"start":1,"end":7}],"resumeCommand":"ao session restore ao-7","namedForQuery":true},` +
				`{"sessionId":"ao-8","sessionName":"Fix calc","projectId":"proj","harness":"claude-code","sessionState":"idle","snippet":"…calc…",` +
				`"createdAt":"2026-12-06T08:00:00Z","messageId":"r5","reviewId":"rv-1","seq":2},` +
				`{"sessionId":"ao-8","sessionName":"Fix calc","sessionState":"idle","snippet":"sign in","createdAt":"2026-12-06T08:01:00Z","reviewId":"rv-1"}]}`
		},
	})
	text, isError := callTool(t, "session_search", map[string]any{"query": "calc"})
	want := `{"results":[{"createdAt":"2026-12-05T23:11:51Z","harness":"codex","projectId":"proj","sessionId":"ao-7","sessionName":"Add divide",` +
		`"sessionState":"terminated","snippet":"…divide…"},{"createdAt":"2026-12-06T08:00:00Z","harness":"claude-code","messageId":"r5","projectId":"proj",` +
		`"reviewId":"rv-1","sessionId":"ao-8","sessionName":"Fix calc","sessionState":"idle","snippet":"…calc…"},` +
		`{"createdAt":"2026-12-06T08:01:00Z","reviewId":"rv-1","sessionId":"ao-8","sessionName":"Fix calc","sessionState":"idle","snippet":"sign in"}],"total":1}`
	if isError || text != want {
		t.Fatalf("answer = %s, want %s", text, want)
	}
	coverage = `{"state":"ready","indexedSources":3,"unsupportedSources":2,"unavailableSources":0,"unindexedHarnesses":["agy"]}`
	if text, _ := callTool(t, "session_search", map[string]any{"query": "calc"}); !strings.Contains(text, `"unindexedHarnesses":["agy"]`) {
		t.Fatalf("answer with skipped sources = %s, want the coverage", text)
	}
}

func TestReviewTriggerPassesThePullRequestURL(t *testing.T) {
	daemon := startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-1/conversation":     fixed(200, bypassConversation),
		"POST /api/v1/sessions/ao-2/reviews/trigger": fixed(201, `{"created":true,"reviews":[],"runs":[]}`),
	})
	if text, isError := callTool(t, "review_trigger", map[string]any{"sessionId": "ao-2", "prUrl": "https://github.com/o/r/pull/9", "agent": "codex", "model": "gpt-6.3-astra", "instructions": "Recovery"}); isError {
		t.Fatalf("review_trigger failed: %s", text)
	}
	if body := daemon.last(t, "POST", "/api/v1/sessions/ao-2/reviews/trigger").body; !strings.Contains(body, `"prUrl":"https://github.com/o/r/pull/9"`) || !strings.Contains(body, `"harness":"codex"`) ||
		!strings.Contains(body, `"agentConfig":{"model":"gpt-6.3-astra"}`) || !strings.Contains(body, `"instructions":"Recovery"`) {
		t.Fatalf("body = %s", body)
	}
}

func TestSessionWaitUntilDoneWaitsForTheTask(t *testing.T) {
	fastWait(t, time.Millisecond)
	reads := 0
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/task": func() (int, string) {
			if reads++; reads < 3 {
				return 200, `{"status":"running","taskId":"ao-2:t1","sessionIds":["ao-2","ao-3"],"reason":"a report from worker ao-3 has not reached the orchestrator yet","fix":""}`
			}
			return 200, `{"status":"done","taskId":"ao-2:t1","sessionIds":["ao-2","ao-3"],"reason":"the orchestrator and its 1 worker(s) finished","fix":"","reply":"PR #7 is open"}`
		},
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "until": "done"})
	if isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, `"taskStatus":"done"`) || !strings.Contains(text, `"reply":"PR #7 is open"`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
	if reads != 3 {
		t.Errorf("reads = %d, want 3", reads)
	}
}

func TestSessionWaitUntilDoneFitsEscapedReplies(t *testing.T) {
	fastWait(t, time.Millisecond)
	done := fixed(200, `{"status":"done","taskId":"x","sessionIds":["x"],"reason":"finished","fix":"","reply":"`+strings.Repeat(`\u0001`, 6000)+`"}`)
	startFakeDaemon(t, map[string]func() (int, string){"GET /api/v1/sessions/ao-2/task": done, "GET /api/v1/sessions/ao-3/task": done})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2", "ao-3"}, "until": "done"})
	var out struct {
		Sessions []struct{ TaskStatus, Reply string } `json:"sessions"`
	}
	if isError || json.Unmarshal([]byte(text), &out) != nil || len(out.Sessions) != 2 || out.Sessions[1].TaskStatus != "done" || !strings.Contains(out.Sessions[1].Reply, "[cut:") {
		t.Fatalf("isError = %v, %d bytes: %.200s", isError, len(text), text)
	}
}

func TestSessionWaitUntilDoneTimesOutWhileRunning(t *testing.T) {
	fastWait(t, 10*time.Millisecond)
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/task": fixed(200, `{"status":"running","taskId":"ao-2:t1","sessionIds":["ao-2"],"reason":"the agent is working on it","fix":""}`),
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2"}, "until": "done", "timeoutSec": 1})
	if isError || !strings.Contains(text, `"timedOut":true`) || !strings.Contains(text, `"taskStatus":"running"`) {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
}

func TestSessionWaitUntilDoneRefusals(t *testing.T) {
	fastWait(t, time.Millisecond)
	startFakeDaemon(t, map[string]func() (int, string){
		"GET /api/v1/sessions/ao-2/task": fixed(409, `{"code":"SESSION_MODE_MISMATCH","message":"session ao-2 is a terminal session; task status needs a Chat session"}`),
		"GET /api/v1/sessions/ao-3/task": fixed(404, `{"code":"ROUTE_NOT_FOUND","message":"GET /api/v1/sessions/ao-3/task has no handler"}`),
	})
	text, isError := callTool(t, "session_wait", map[string]any{"sessionIds": []string{"ao-2", "ao-3"}, "until": "done"})
	if isError || !strings.Contains(text, `"timedOut":false`) || !strings.Contains(text, "terminal session") || !strings.Contains(text, "too old for until") {
		t.Fatalf("isError = %v, text = %s", isError, text)
	}
}

func TestToolSelectionIsNeverSilentlyDropped(t *testing.T) {
	daemon := startFakeDaemon(t, nil)
	for _, tc := range []struct {
		tool, field string
		args        map[string]any
	}{
		{"session_spawn", "agent", map[string]any{"prompt": "fix", "agent": "codex"}},
		{"session_spawn", "accountId", map[string]any{"prompt": "fix", "accountId": "work"}},
		{"subagent_start", "harness", map[string]any{"task": "fix", "harness": "codex"}},
		{"session_restore", "model", map[string]any{"sessionId": "ao-2", "model": "opus"}},
		{"session_switch", "account", map[string]any{"sessionId": "ao-2", "harness": "codex", "account": "work"}},
		{"automation_update", "effort", map[string]any{"automationId": "a", "effort": "high"}},
	} {
		text, isError := callTool(t, tc.tool, tc.args)
		if !isError || !strings.Contains(text, tc.field) || len(daemon.seen()) != 0 {
			t.Fatalf("%s: %s, calls=%+v", tc.tool, text, daemon.seen())
		}
	}
}

func TestSessionSwitchNeedsConfirmation(t *testing.T) {
	for _, tc := range []struct {
		name, reply string
		failed      bool
	}{
		{"missing status", "{}", true},
		{"queued", `{"status":"ok","switchPending":true}`, true},
		{"confirmed", `{"status":"ok","settingsUpdated":true,"warnings":["check model"]}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			daemon := startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-1/conversation":     fixed(200, bypassConversation),
				"POST /api/v1/sessions/ao-2/provider-switch": fixed(200, tc.reply),
			})
			text, isError := callTool(t, "session_switch", map[string]any{"sessionId": "ao-2", "harness": "codex", "model": "chosen", "effort": "high"})
			if isError != tc.failed || isError && !strings.Contains(text, "session_get") || !isError && !strings.Contains(text, "check model") {
				t.Fatalf("error=%v text=%s", isError, text)
			}
			var body map[string]any
			if err := json.Unmarshal([]byte(daemon.last(t, "POST", "/api/v1/sessions/ao-2/provider-switch").body), &body); err != nil || body["targetHarness"] != "codex" || body["effort"] != "high" || body["model"] != "chosen" {
				t.Fatalf("body=%v err=%v", body, err)
			}
		})
	}
}

func TestSessionToolsRejectUnconfirmedStarts(t *testing.T) {
	for _, tc := range []struct {
		tool, reply, want string
		args              map[string]any
	}{
		{"session_spawn", `{"session":{}}`, "session_list", map[string]any{"prompt": "fix", "projectId": "p"}},
		{"subagent_start", `{"session":{"id":"ao-9","provisionState":"failed","provisionError":"model rejected"}}`, "model rejected", map[string]any{"task": "fix"}},
	} {
		t.Run(tc.tool, func(t *testing.T) {
			startFakeDaemon(t, map[string]func() (int, string){
				"GET /api/v1/sessions/ao-1/conversation": fixed(200, bypassConversation),
				"POST /api/v1/sessions":                  fixed(200, tc.reply),
			})
			if text, isError := callTool(t, tc.tool, tc.args); !isError || !strings.Contains(text, tc.want) {
				t.Fatalf("error=%v text=%s", isError, text)
			}
		})
	}
}
