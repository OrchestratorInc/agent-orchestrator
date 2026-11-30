package agenttools

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcprpc"
)

// fakeDaemon is a chi router standing in for the daemon's /api/v1 routes.
type fakeDaemon struct {
	mu       sync.Mutex
	router   chi.Router
	requests []string
	bodies   map[string]string
}

func newFakeDaemon() *fakeDaemon {
	d := &fakeDaemon{router: chi.NewRouter(), bodies: map[string]string{}}
	return d
}

func (d *fakeDaemon) handle(method, pattern string, h func(w http.ResponseWriter, r *http.Request)) {
	d.router.MethodFunc(method, "/api/v1/"+pattern, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		d.mu.Lock()
		d.requests = append(d.requests, r.Method+" "+r.URL.RequestURI())
		d.bodies[r.Method+" "+r.URL.Path] = string(body)
		d.mu.Unlock()
		h(w, r)
	})
}

func (d *fakeDaemon) body(key string) map[string]any {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out map[string]any
	_ = json.Unmarshal([]byte(d.bodies[key]), &out)
	return out
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func apiError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"error": "x", "code": code, "message": message})
}

type fakeChanges struct {
	mu     sync.Mutex
	events []cdc.Event
	subs   map[int]func(cdc.Event)
	next   int
}

func (f *fakeChanges) EventsAfter(_ context.Context, after int64, limit int) ([]cdc.Event, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []cdc.Event
	for _, e := range f.events {
		if e.Seq > after && len(out) < limit {
			out = append(out, e)
		}
	}
	return out, nil
}

func (f *fakeChanges) LatestSeq(context.Context) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.events) == 0 {
		return 0, nil
	}
	return f.events[len(f.events)-1].Seq, nil
}

func (f *fakeChanges) Subscribe(fn func(cdc.Event)) func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.subs == nil {
		f.subs = map[int]func(cdc.Event){}
	}
	id := f.next
	f.next++
	f.subs[id] = fn
	return func() { f.mu.Lock(); delete(f.subs, id); f.mu.Unlock() }
}

func (f *fakeChanges) publish(e cdc.Event) {
	f.mu.Lock()
	f.events = append(f.events, e)
	subs := make([]func(cdc.Event), 0, len(f.subs))
	for _, s := range f.subs {
		subs = append(subs, s)
	}
	f.mu.Unlock()
	for _, s := range subs {
		s(e)
	}
}

func newTestRegistry(d *fakeDaemon, changes *fakeChanges) *Registry {
	deps := Deps{API: &RouterAPI{Handler: d.router}, Version: "test", Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if changes != nil {
		deps.Changes, deps.Live = changes, changes
	}
	return New(deps)
}

func as(scope domain.MCPScope) context.Context {
	return mcpauth.WithCaller(context.Background(), mcpauth.Caller{GrantID: "g1", App: "Claude Code", Scope: scope})
}

func call(ctx context.Context, t *testing.T, r *Registry, name, args string) mcprpc.Result {
	t.Helper()
	res, err := r.Call(ctx, name, json.RawMessage(args))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return res
}

func text(res mcprpc.Result) string { return res.Content[0].Text }

func decode(t *testing.T, res mcprpc.Result) map[string]any {
	t.Helper()
	if res.IsError {
		t.Fatalf("tool failed: %s", text(res))
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(text(res)), &out); err != nil {
		t.Fatalf("result is not JSON: %v\n%s", err, text(res))
	}
	return out
}

func TestRegistryOffersToolsByScope(t *testing.T) {
	r := newTestRegistry(newFakeDaemon(), nil)
	names := func(ctx context.Context) []string {
		var out []string
		for _, tool := range r.List(ctx) {
			out = append(out, tool.Name)
		}
		return out
	}
	readTools := names(as(domain.MCPScopeRead))
	if len(readTools) != 15 || strings.Contains(strings.Join(readTools, ","), "spawn") {
		t.Fatalf("read tools = %v", readTools)
	}
	if all := names(as(domain.MCPScopeFull)); len(all) != 32 {
		t.Fatalf("full tools = %d %v", len(all), all)
	}
	if got := names(context.Background()); len(got) != 0 {
		t.Fatalf("anonymous tools = %v", got)
	}
	if _, err := r.Call(as(domain.MCPScopeRead), "worker_spawn", json.RawMessage(`{"project":"p","task":"x"}`)); !errors.Is(err, mcprpc.ErrUnknownTool) {
		t.Fatalf("read caller ran a full tool: %v", err)
	}
	if _, err := r.Call(context.Background(), "status", json.RawMessage(`{}`)); !errors.Is(err, mcprpc.ErrUnknownTool) {
		t.Fatalf("anonymous caller ran a tool: %v", err)
	}
	for _, tool := range r.List(as(domain.MCPScopeFull)) {
		if tool.Description == "" || tool.InputSchema["type"] != "object" {
			t.Errorf("%s lacks a description or object schema", tool.Name)
		}
	}
}

func TestArgumentsAreStrict(t *testing.T) {
	r := newTestRegistry(newFakeDaemon(), nil)
	ctx := as(domain.MCPScopeFull)
	if res := call(ctx, t, r, "session_get", `{"sesion":"x"}`); !res.IsError || !strings.Contains(text(res), "unknown field") {
		t.Fatalf("typo accepted: %s", text(res))
	}
	if res := call(ctx, t, r, "session_get", `{}`); !res.IsError || !strings.Contains(text(res), "session is required") {
		t.Fatalf("missing session accepted: %s", text(res))
	}
	if res := call(ctx, t, r, "worker_spawn", `{"project":"p"}`); !res.IsError || !strings.Contains(text(res), "task is required") {
		t.Fatalf("missing task accepted: %s", text(res))
	}
	if res := call(ctx, t, r, "session_list", `{"kind":"robot"}`); !res.IsError {
		t.Fatalf("bad kind accepted: %s", text(res))
	}
}

func TestRouterAPIReplaysUnderAnOuterChiRequest(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodGet, "sessions/{id}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"session": map[string]any{"id": chi.URLParam(r, "id"), "kind": "worker", "status": "working"}})
	})
	api := &RouterAPI{Handler: d.router}
	// The MCP endpoint is itself a chi route; its route context must not leak
	// into the replayed request.
	outer := chi.NewRouter()
	var got sessionResponseDTO
	var callErr error
	outer.Post("/api/v1/mcp", func(_ http.ResponseWriter, r *http.Request) {
		callErr = api.Do(r.Context(), http.MethodGet, "sessions/abc-1", nil, &got)
	})
	outer.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/mcp", nil))
	if callErr != nil || got.Session.ID != "abc-1" {
		t.Fatalf("replay = %+v, %v", got, callErr)
	}
}

func TestDaemonErrorsBecomeToolErrors(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodGet, "sessions/{id}", func(w http.ResponseWriter, _ *http.Request) {
		apiError(w, http.StatusNotFound, "SESSION_NOT_FOUND", "session not found")
	})
	res := call(as(domain.MCPScopeRead), t, newTestRegistry(d, nil), "session_get", `{"session":"nope"}`)
	if !res.IsError || text(res) != "SESSION_NOT_FOUND: session not found" {
		t.Fatalf("result = %+v", res)
	}
	d.handle(http.MethodGet, "projects/{id}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"code": "BOOM", "message": "broke", "requestId": "req-42"})
	})
	err := (&RouterAPI{Handler: d.router}).Do(context.Background(), http.MethodGet, "projects/api", nil, nil)
	if err == nil || err.Error() != "BOOM: broke (request req-42)" {
		t.Fatalf("request id not kept: %v", err)
	}
	var unready *RouterAPI
	if err := unready.Do(context.Background(), http.MethodGet, "x", nil, nil); err == nil {
		t.Fatal("an unwired API must fail")
	}
}

func sampleSession(id, project, kind, activity string) map[string]any {
	return map[string]any{
		"id": id, "projectId": project, "kind": kind, "harness": "codex", "displayName": "Fix login",
		"status": "working", "activity": map[string]any{"state": activity}, "isTerminated": false,
		"branch": "fix/login", "prs": []any{map[string]any{"number": 7, "url": "https://x/pr/7", "state": "open", "ci": "passing"}},
		// Fields a tool must never pass on.
		"metadata":         map[string]any{"token": "secret-meta"},
		"terminalHandleId": "secret-handle",
	}
}

func TestReadToolsReturnOnlySafeFields(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodGet, "projects", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"projects": []any{
			map[string]any{"id": "api", "name": "API", "kind": "single_repo", "path": "/src/api"},
			map[string]any{"id": "web", "name": "Web", "kind": "single_repo", "path": "/src/web", "folderMissing": true},
		}})
	})
	d.handle(http.MethodGet, "projects/{id}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "project": map[string]any{
			"id": "api", "name": "API", "repo": "o/api", "defaultBranch": "main",
			"config": map[string]any{"env": map[string]any{"API_KEY": "secret-env"}, "worker": map[string]any{"agent": "codex"}},
		}})
	})
	d.handle(http.MethodGet, "orchestrators", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"sessions": []any{sampleSession("api-orch", "api", "orchestrator", "idle")}})
	})
	d.handle(http.MethodGet, "sessions", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("active") != "true" {
			t.Errorf("session list without active filter: %s", r.URL.RawQuery)
		}
		writeJSON(w, http.StatusOK, map[string]any{"sessions": []any{sampleSession("api-1", "api", "worker", "active"), sampleSession("api-2", "api", "worker", "idle")}, "nextCursor": "c2"})
	})
	d.handle(http.MethodGet, "sessions/{id}/history", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("limit") != "10" {
			t.Errorf("history limit = %s", r.URL.RawQuery)
		}
		writeJSON(w, http.StatusOK, map[string]any{"turns": []any{map[string]any{"userRequest": "go", "agentResponse": strings.Repeat("a", 5000)}}, "total": 1, "offset": 0})
	})
	r := newTestRegistry(d, nil)
	ctx := as(domain.MCPScopeRead)

	projects := decode(t, call(ctx, t, r, "project_list", `{}`))
	list := projects["projects"].([]any)
	api := list[0].(map[string]any)
	if projects["host"] != "local" || api["orchestrator"] != "api-orch" || api["orchestratorLink"] != "ao-app://sessions/api/api-orch" || api["liveWorkers"] != float64(2) {
		t.Fatalf("project_list = %v", projects)
	}
	if list[1].(map[string]any)["problem"] == nil {
		t.Fatalf("missing folder not reported: %v", list[1])
	}

	got := call(ctx, t, r, "project_get", `{"project":"api"}`)
	if strings.Contains(text(got), "secret-env") || strings.Contains(text(got), "API_KEY") {
		t.Fatalf("project_get leaked environment: %s", text(got))
	}
	if p := decode(t, got)["project"].(map[string]any); p["workerAgent"] != "codex" || p["repo"] != "o/api" {
		t.Fatalf("project_get = %v", p)
	}

	sessions := call(ctx, t, r, "session_list", `{"project":"api","limit":500}`)
	if strings.Contains(text(sessions), "secret-") {
		t.Fatalf("session_list leaked fields: %s", text(sessions))
	}
	out := decode(t, sessions)
	first := out["sessions"].([]any)[0].(map[string]any)
	if out["nextCursor"] != "c2" || first["agent"] != "codex" || first["activity"] != "active" || first["prs"] == nil ||
		first["link"] != "ao-app://sessions/api/"+first["id"].(string) {
		t.Fatalf("session_list = %v", out)
	}
	if !strings.Contains(strings.Join(d.requests, " "), "limit=50") {
		t.Fatalf("an oversized limit must fall back to 50: %v", d.requests)
	}

	history := decode(t, call(ctx, t, r, "session_history", `{"session":"api-1"}`))
	turn := history["turns"].([]any)[0].(map[string]any)
	if len(turn["agentResponse"].(string)) > maxTurnChars+4 {
		t.Fatalf("history turn not clipped: %d", len(turn["agentResponse"].(string)))
	}
}

func TestWorkerSpawnSendsWhatAoSpawnSends(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodPost, "sessions", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusCreated, map[string]any{"session": sampleSession("api-9", "api", "worker", "active")})
	})
	d.handle(http.MethodPost, "sessions/{id}/pr/claim", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{})
	})
	res := decode(t, call(as(domain.MCPScopeFull), t, newTestRegistry(d, nil), "worker_spawn",
		`{"project":"api","task":"Add rate limits","agent":"codex","name":"Rate limits","base":"main","claim_pr":"42"}`))
	body := d.body("POST /api/v1/sessions")
	if body["projectId"] != "api" || body["kind"] != "worker" || body["prompt"] != "Add rate limits" || body["harness"] != "codex" ||
		body["async"] != true || body["displayName"] != "Rate limits" || body["displayNameExplicit"] != true || body["baseBranch"] != "main" {
		t.Fatalf("spawn body = %v", body)
	}
	if claim := d.body("POST /api/v1/sessions/api-9/pr/claim"); claim["pr"] != "42" {
		t.Fatalf("claim body = %v", claim)
	}
	if res["session"].(map[string]any)["id"] != "api-9" || res["claimedPR"] != "42" {
		t.Fatalf("result = %v", res)
	}
}

func TestSessionSendRetriesWhileInterfaceSwitches(t *testing.T) {
	old := transitionBackoff
	transitionBackoff = time.Millisecond
	t.Cleanup(func() { transitionBackoff = old })
	d := newFakeDaemon()
	attempts := 0
	d.handle(http.MethodPost, "sessions/{id}/send", func(w http.ResponseWriter, _ *http.Request) {
		attempts++
		if attempts < 3 {
			apiError(w, http.StatusConflict, "CHAT_INTERFACE_TRANSITION", "switching")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{})
	})
	res := decode(t, call(as(domain.MCPScopeFull), t, newTestRegistry(d, nil), "session_send", `{"session":"api-1","message":"hi"}`))
	if attempts != 3 || res["delivered"] != true {
		t.Fatalf("attempts = %d result = %v", attempts, res)
	}
	if body := d.body("POST /api/v1/sessions/api-1/send"); body["message"] != "hi" || body["userAuthored"] != true {
		t.Fatalf("send body = %v", body)
	}
}

func TestSessionActionsHitTheirRoutes(t *testing.T) {
	d := newFakeDaemon()
	for _, route := range []string{"sessions/{id}/conversation/interrupt", "sessions/{id}/kill", "sessions/{id}/restore"} {
		d.handle(http.MethodPost, route, func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, http.StatusOK, map[string]any{}) })
	}
	r := newTestRegistry(d, nil)
	for tool, want := range map[string]string{"session_interrupt": "/conversation/interrupt", "session_kill": "/kill", "session_restore": "/restore"} {
		d.requests = nil
		res := decode(t, call(as(domain.MCPScopeFull), t, r, tool, `{"session":"a b"}`))
		if len(d.requests) != 1 || d.requests[0] != "POST /api/v1/sessions/a%20b"+want || res["session"] != "a b" {
			t.Errorf("%s: requests = %v result = %v", tool, d.requests, res)
		}
	}
}

func TestWaitForEvent(t *testing.T) {
	oldPoll := pollInterval
	pollInterval = 10 * time.Millisecond
	t.Cleanup(func() { pollInterval = oldPoll })
	changes := &fakeChanges{}
	changes.publish(cdc.Event{Seq: 1, Type: cdc.EventSessionUpdated, ProjectID: "api", SessionID: "api-1"})
	changes.publish(cdc.Event{Seq: 2, Type: cdc.EventPRCreated, ProjectID: "web", SessionID: "web-1"})
	r := newTestRegistry(newFakeDaemon(), changes)
	ctx := as(domain.MCPScopeRead)

	out := decode(t, call(ctx, t, r, "wait_for_event", `{"after":0,"projects":["web"]}`))
	events := out["events"].([]any)
	if len(events) != 1 || events[0].(map[string]any)["session"] != "web-1" || out["cursor"] != float64(2) {
		t.Fatalf("filtered replay = %v", out)
	}
	out = decode(t, call(ctx, t, r, "wait_for_event", `{"timeout_s":0}`))
	if out["timedOut"] != true || out["cursor"] != float64(2) {
		t.Fatalf("no-wait call = %v", out)
	}
	go func() {
		time.Sleep(30 * time.Millisecond)
		changes.publish(cdc.Event{Seq: 3, Type: cdc.EventSessionUpdated, ProjectID: "api", SessionID: "api-2"})
	}()
	out = decode(t, call(ctx, t, r, "wait_for_event", `{"after":2,"sessions":["api-2"],"timeout_s":5}`))
	if len(out["events"].([]any)) != 1 || out["cursor"] != float64(3) {
		t.Fatalf("live wait = %v", out)
	}
	if res := call(ctx, t, r, "wait_for_event", `{"timeout_s":51}`); !res.IsError {
		t.Fatal("over-long wait accepted")
	}
	if res := call(ctx, t, newTestRegistry(newFakeDaemon(), nil), "wait_for_event", `{"timeout_s":0}`); !res.IsError {
		t.Fatal("events without a change log must fail clearly")
	}
}

func TestOrchestratorAskWaitsForTheReply(t *testing.T) {
	oldPoll := pollInterval
	pollInterval = 10 * time.Millisecond
	t.Cleanup(func() { pollInterval = oldPoll })
	changes := &fakeChanges{}
	d := newFakeDaemon()
	var mu sync.Mutex
	replied := false
	d.handle(http.MethodPost, "orchestrators", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"orchestrator": map[string]any{"id": "api-orch", "projectId": "api"}})
	})
	d.handle(http.MethodGet, "sessions/{id}", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		state := "active"
		if replied {
			state = "idle"
		}
		writeJSON(w, http.StatusOK, map[string]any{"session": sampleSession("api-orch", "api", "orchestrator", state)})
	})
	d.handle(http.MethodGet, "sessions/{id}/history", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if replied {
			writeJSON(w, http.StatusOK, map[string]any{"turns": []any{map[string]any{"userRequest": "fix it", "agentResponse": "Started api-10 on it."}}, "total": 4})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"turns": []any{map[string]any{"userRequest": "old", "agentResponse": "old answer"}}, "total": 3})
	})
	d.handle(http.MethodPost, "sessions/{id}/send", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{})
		go func() {
			time.Sleep(30 * time.Millisecond)
			mu.Lock()
			replied = true
			mu.Unlock()
			changes.publish(cdc.Event{Seq: 9, Type: cdc.EventSessionUpdated, ProjectID: "api", SessionID: "api-orch"})
		}()
	})
	r := newTestRegistry(d, changes)
	out := decode(t, call(as(domain.MCPScopeFull), t, r, "orchestrator_ask", `{"project":"api","message":"fix it","wait_s":5}`))
	if out["status"] != "replied" || out["reply"] != "Started api-10 on it." || out["orchestrator"] != "api-orch" {
		t.Fatalf("ask = %v", out)
	}

	// Without waiting, the message is still delivered.
	out = decode(t, call(as(domain.MCPScopeFull), t, r, "orchestrator_ask", `{"project":"api","message":"again","wait_s":0}`))
	if out["status"] != "sent" || out["delivered"] != true {
		t.Fatalf("no-wait ask = %v", out)
	}
}

func TestOrchestratorAskReportsStillWorking(t *testing.T) {
	oldPoll := pollInterval
	pollInterval = 10 * time.Millisecond
	t.Cleanup(func() { pollInterval = oldPoll })
	d := newFakeDaemon()
	d.handle(http.MethodPost, "orchestrators", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"orchestrator": map[string]any{"id": "api-orch"}})
	})
	d.handle(http.MethodGet, "sessions/{id}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"session": sampleSession("api-orch", "api", "orchestrator", "active")})
	})
	d.handle(http.MethodGet, "sessions/{id}/history", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"turns": []any{}, "total": 0})
	})
	d.handle(http.MethodPost, "sessions/{id}/send", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, http.StatusOK, map[string]any{}) })
	start := time.Now()
	out := decode(t, call(as(domain.MCPScopeFull), t, newTestRegistry(d, &fakeChanges{}), "orchestrator_ask", `{"project":"api","message":"big job","wait_s":1}`))
	if out["status"] != "still_working" || out["cursor"] == nil || time.Since(start) > 3*time.Second {
		t.Fatalf("ask = %v after %s", out, time.Since(start))
	}
}

func TestStatusReportsCaller(t *testing.T) {
	out := decode(t, call(as(domain.MCPScopeRead), t, newTestRegistry(newFakeDaemon(), nil), "status", `{}`))
	if out["app"] != "Claude Code" || out["access"] != "read" || out["version"] != "test" || out["events"] != false {
		t.Fatalf("status = %v", out)
	}
}

func TestScanStopsAtTheDeadline(t *testing.T) {
	changes := &fakeChanges{}
	for i := int64(1); i <= 3*eventsBatch; i++ {
		changes.publish(cdc.Event{Seq: i, Type: cdc.EventSessionUpdated, SessionID: "other"})
	}
	ts := &toolset{deps: Deps{Changes: changes}}
	found, cursor, err := ts.scanEvents(context.Background(), 0, eventFilter{sessions: []string{"wanted"}}, time.Now())
	if err != nil || len(found) != 0 || cursor != eventsBatch {
		t.Fatalf("scan past its deadline read on: found=%d cursor=%d err=%v", len(found), cursor, err)
	}
	_, cursor, _ = ts.scanEvents(context.Background(), 0, eventFilter{sessions: []string{"wanted"}}, time.Now().Add(time.Minute))
	if cursor != 3*eventsBatch {
		t.Fatalf("scan within its deadline stopped early at %d", cursor)
	}
}

func TestAsksToOneOrchestratorRunOneAtATime(t *testing.T) {
	ts := &toolset{}
	unlock, err := ts.lockAsk(context.Background(), "orch-1", 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ts.lockAsk(context.Background(), "orch-1", 0); !errors.Is(err, errAskBusy) {
		t.Fatalf("second ask without waiting = %v", err)
	}
	if _, err := ts.lockAsk(context.Background(), "orch-1", 20*time.Millisecond); !errors.Is(err, errAskBusy) {
		t.Fatalf("second ask past its wait = %v", err)
	}
	other, err := ts.lockAsk(context.Background(), "orch-2", 0)
	if err != nil {
		t.Fatalf("another orchestrator was blocked: %v", err)
	}
	other()
	go func() { time.Sleep(20 * time.Millisecond); unlock() }()
	next, err := ts.lockAsk(context.Background(), "orch-1", time.Second)
	if err != nil {
		t.Fatalf("ask did not get the slot once it was free: %v", err)
	}
	next()
}

func TestSessionLinkOpensTheDesktopApp(t *testing.T) {
	for _, tc := range []struct{ project, id, want string }{
		{"api", "api-1", "ao-app://sessions/api/api-1"},
		{"my project", "a/b", "ao-app://sessions/my%20project/a%2Fb"},
		{"", "api-1", ""},
	} {
		if got := sessionLink(tc.project, tc.id); got != tc.want {
			t.Errorf("sessionLink(%q, %q) = %q, want %q", tc.project, tc.id, got, tc.want)
		}
	}
}
