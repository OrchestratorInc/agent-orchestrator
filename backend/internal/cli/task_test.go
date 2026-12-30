package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

func TestParseTaskID(t *testing.T) {
	cases := []struct {
		raw     string
		want    taskID
		wantErr bool
	}{
		{raw: "repo-1", want: taskID{session: "repo-1"}},
		{raw: " repo-2:7a1f-turn ", want: taskID{session: "repo-2", turn: "7a1f-turn"}},
		{raw: "repo-2:a:b", want: taskID{session: "repo-2", turn: "a:b"}},
		{raw: "repo-2 : t1 ", want: taskID{session: "repo-2", turn: "t1"}},
		{raw: "", wantErr: true},
		{raw: "bad id", wantErr: true},
		{raw: "repo-2:", wantErr: true},
		{raw: ":turn", wantErr: true},
	}
	for _, tc := range cases {
		got, err := parseTaskID(tc.raw)
		if tc.wantErr {
			var ue usageError
			if !errors.As(err, &ue) {
				t.Errorf("parseTaskID(%q) err = %v, want usage error", tc.raw, err)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Errorf("parseTaskID(%q) = %+v, %v; want %+v", tc.raw, got, err, tc.want)
		}
		if want := tc.want.session + map[bool]string{true: ":" + tc.want.turn, false: ""}[tc.want.turn != ""]; got.String() != want {
			t.Errorf("taskID(%q).String() = %q, want %q", tc.raw, got.String(), want)
		}
	}
}

func decodeTaskConversation(t *testing.T, raw string) *taskConversation {
	t.Helper()
	var conv taskConversation
	if err := json.Unmarshal([]byte(raw), &conv); err != nil {
		t.Fatalf("decode conversation: %v", err)
	}
	return &conv
}

func TestEvaluateTask(t *testing.T) {
	chat := taskSession{ID: "repo-1", Mode: "chat", ProvisionState: "ready"}
	tui := func(activity string) taskSession {
		s := taskSession{ID: "repo-1", Mode: "tui", ProvisionState: "ready"}
		s.Activity.State = activity
		return s
	}
	blocked := chat
	blocked.Activity.State = "blocked"

	cases := []struct {
		name        string
		sess        taskSession
		conv        string
		turn        string
		wantStatus  string
		wantReason  string
		wantCode    string
		wantSpawned []string
	}{
		{name: "archived with no readable history", sess: taskSession{ID: "repo-1", IsTerminated: true}, wantStatus: taskStatusFailed, wantReason: "archived"},
		{name: "provision failed", sess: taskSession{ID: "repo-1", ProvisionState: "failed", ProvisionError: "default branch is unresolved"}, wantStatus: taskStatusFailed, wantReason: "default branch is unresolved"},
		{name: "provisioning", sess: taskSession{ID: "repo-1", ProvisionState: "provisioning"}, wantStatus: taskStatusStarting},
		{name: "tui active", sess: tui("active"), wantStatus: taskStatusRunning},
		{name: "tui blocked", sess: tui("blocked"), wantStatus: taskStatusNeedsInput},
		// At its prompt before and after the task looks the same, so never "done".
		{name: "tui at its prompt", sess: tui("waiting_input"), wantStatus: taskStatusStarting},
		{name: "tui exited", sess: tui("exited"), wantStatus: taskStatusFailed},
		{name: "tui idle", sess: tui("idle"), wantStatus: taskStatusStarting},
		{name: "no turns yet", sess: chat, conv: `{"turns":[]}`, wantStatus: taskStatusStarting},
		{name: "first turn queued", sess: chat, conv: `{"turns":[{"id":"t1","state":"queued"}]}`, wantStatus: taskStatusQueued},
		{name: "first turn running", sess: chat, conv: `{"turns":[{"id":"t1","state":"running"}]}`, wantStatus: taskStatusRunning},
		{name: "first turn completed", sess: chat, conv: `{"turns":[{"id":"t1","state":"completed"}]}`, wantStatus: taskStatusDone},
		{
			name: "signed out", sess: chat,
			conv:       `{"turns":[{"id":"t1","state":"failed","failureCode":"auth_required","errorMessage":"Not logged in · Please run /login"}]}`,
			wantStatus: taskStatusFailed, wantReason: "Not logged in · Please run /login (auth_required)", wantCode: "auth_required",
		},
		{name: "provider key missing", sess: chat, conv: `{"turns":[{"id":"t1","state":"failed","failureCode":"provider_key_missing"}]}`, wantStatus: taskStatusFailed, wantCode: "provider_key_missing"},
		{name: "interrupted", sess: chat, conv: `{"turns":[{"id":"t1","state":"interrupted"}]}`, wantStatus: taskStatusFailed, wantReason: "interrupted"},
		{name: "cancelled", sess: chat, conv: `{"turns":[{"id":"t1","state":"cancelled"}]}`, wantStatus: taskStatusFailed, wantReason: "cancelled"},
		{
			name: "re-auth event before any turn", sess: chat,
			conv:       `{"turns":[],"activities":[{"activityKind":"system","status":"completed","detail":{"event":"auth.reauth_required"}}]}`,
			wantStatus: taskStatusFailed, wantCode: "auth_required",
		},
		{
			name: "retried turn follows the retry", sess: chat,
			conv:       `{"turns":[{"id":"t1","state":"failed","failureCode":"auth_required"},{"id":"t2","state":"running","retryOfTurnId":"t1"}]}`,
			wantStatus: taskStatusRunning,
		},
		{
			name: "pending approval", sess: chat,
			conv:       `{"turns":[{"id":"t1","state":"running"}],"activities":[{"turnId":"t1","activityKind":"approval","status":"pending"}]}`,
			wantStatus: taskStatusNeedsInput,
		},
		// The session state is read before the conversation and may describe an
		// earlier turn, so a chat task relies on its own turn's pending activity.
		{name: "session blocked without a pending activity on the turn", sess: blocked, conv: `{"turns":[{"id":"t1","state":"running"}]}`, wantStatus: taskStatusRunning},
		{
			name: "a failed attempt's stale approval does not block its retry", sess: chat, turn: "t1",
			conv:       `{"turns":[{"id":"t1","state":"failed"},{"id":"t2","state":"running","retryOfTurnId":"t1"}],"activities":[{"turnId":"t1","activityKind":"approval","status":"pending"}]}`,
			wantStatus: taskStatusRunning,
		},
		{
			name: "a later turn's approval does not reopen a finished task", sess: blocked, turn: "t1",
			conv:       `{"turns":[{"id":"t1","state":"completed"},{"id":"t2","state":"running"}],"activities":[{"turnId":"t2","activityKind":"approval","status":"pending"}]}`,
			wantStatus: taskStatusDone,
		},
		{
			name: "needs input keeps the workers the turn started", sess: chat, turn: "t1",
			conv: `{"turns":[{"id":"t1","state":"running"}],"activities":[
				{"turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}},
				{"turnId":"t1","activityKind":"user_input","status":"pending"}]}`,
			wantStatus: taskStatusNeedsInput, wantSpawned: []string{"repo-4"},
		},
		{
			name: "workers from every attempt of a retried task", sess: chat, turn: "t1",
			conv: `{"turns":[{"id":"t1","state":"failed"},{"id":"t0","state":"completed"},{"id":"t2","state":"running","retryOfTurnId":"t1"}],"activities":[
				{"turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}},
				{"turnId":"t0","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
				{"turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-5"}}]}`,
			wantStatus: taskStatusRunning, wantSpawned: []string{"repo-4", "repo-5"},
		},
		{
			name: "orchestrator turn picks the named turn", sess: chat, turn: "t2",
			conv:       `{"turns":[{"id":"t1","state":"completed"},{"id":"t2","state":"running"}]}`,
			wantStatus: taskStatusRunning,
		},
		{
			// With the whole history loaded, a named turn that is not in it is a
			// wrong task id, not an agent that has yet to start.
			name: "named turn absent from the full history", sess: chat, turn: "t9",
			conv:       `{"turns":[{"id":"t1","state":"running"}]}`,
			wantStatus: taskStatusFailed, wantReason: "turn t9 is not in session repo-1's history",
		},
		{
			name: "missing named turn wins over a sign-in event", sess: chat, turn: "t9",
			conv:       `{"turns":[{"id":"t1","state":"completed"}],"activities":[{"activityKind":"system","status":"completed","detail":{"event":"auth.reauth_required"}}]}`,
			wantStatus: taskStatusFailed, wantReason: "turn t9 is not in session repo-1's history",
		},
		{
			name: "named turn not in the loaded page yet", sess: chat, turn: "t9",
			conv:       `{"hasMoreBefore":true,"turns":[{"id":"t1","state":"running"}]}`,
			wantStatus: taskStatusStarting,
		},
		{
			name: "archived after the turn completed stays done", sess: taskSession{ID: "repo-1", Mode: "chat", ProvisionState: "ready", IsTerminated: true},
			conv:       `{"turns":[{"id":"t1","state":"completed"}]}`,
			wantStatus: taskStatusDone,
		},
		{
			name: "archived before the turn finished fails", sess: taskSession{ID: "repo-1", Mode: "chat", ProvisionState: "ready", IsTerminated: true},
			conv:       `{"turns":[{"id":"t1","state":"running"}]}`,
			wantStatus: taskStatusFailed, wantReason: "archived before the task finished",
		},
		{
			name: "batched turn follows the turn that delivered it", sess: chat, turn: "t3",
			conv:       `{"batchedDeliveries":[{"turnId":"t3","deliveredWithTurnId":"t2"}],"turns":[{"id":"t2","state":"completed"}]}`,
			wantStatus: taskStatusDone,
		},
		{
			name: "orchestrator lists the workers it spawned", sess: chat, turn: "t2",
			conv: `{"turns":[{"id":"t2","state":"completed"}],"activities":[
				{"turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}},
				{"turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
				{"turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.renamed","targetSessionId":"repo-5"}}]}`,
			wantStatus: taskStatusDone, wantSpawned: []string{"repo-4"},
		},
		{
			// Older history existing says nothing about the task's own turn.
			name: "first turn not loaded", sess: chat,
			conv:       `{"hasMoreBefore":true,"turns":[{"id":"t50","state":"running"}]}`,
			wantStatus: taskStatusStarting,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var conv *taskConversation
			if tc.conv != "" {
				conv = decodeTaskConversation(t, tc.conv)
			}
			got := evaluateTaskTurn(tc.sess, conv, tc.turn, false)
			if got.status != tc.wantStatus {
				t.Fatalf("status = %q (%s), want %q", got.status, got.reason, tc.wantStatus)
			}
			if tc.wantReason != "" && !strings.Contains(got.reason, tc.wantReason) {
				t.Fatalf("reason = %q, want it to contain %q", got.reason, tc.wantReason)
			}
			if got.failureCode != tc.wantCode {
				t.Fatalf("failureCode = %q, want %q", got.failureCode, tc.wantCode)
			}
			if !reflect.DeepEqual(got.spawned, tc.wantSpawned) {
				t.Fatalf("spawned = %v, want %v", got.spawned, tc.wantSpawned)
			}
		})
	}
}

// taskDaemon is a scripted daemon for `ao task` command tests.
type taskDaemon struct {
	mu         sync.Mutex
	lastQuery  string
	allQueries []string
	requests   []string
	bodies     map[string]string
	// routes maps "METHOD /path" to a status and body.
	routes map[string]func() (int, string)
	// taskRoute serves GET /sessions/{id}/task with the daemon's evaluator.
	taskRoute bool
	handler   http.Handler
}

func newTaskDaemon(t *testing.T) *taskDaemon {
	t.Helper()
	d := &taskDaemon{bodies: map[string]string{}, routes: map[string]func() (int, string){
		"GET /api/v1/projects/repo": func() (int, string) {
			return 200, `{"project":{"id":"repo","path":"/tmp/repo","config":{"worker":{"agent":"claude-code"},"orchestrator":{"agent":"claude-code"}}}}`
		},
		"POST /api/v1/agents/claude-code/probe": func() (int, string) {
			return 200, `{"agent":{"id":"claude-code","authStatus":"configured"},"supported":true,"installed":true}`
		},
		"GET /api/v1/agents/auth-plans": func() (int, string) {
			return 200, `{"plans":[{"agentId":"codex","displayCommand":"codex login"},{"agentId":"claude-code","displayCommand":"claude auth login"}]}`
		},
	}}
	cfg := setConfigEnv(t)
	d.handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Method + " " + r.URL.Path
		body, _ := io.ReadAll(r.Body)
		d.mu.Lock()
		if key != cliInvokedRequest {
			d.requests = append(d.requests, key)
			d.bodies[key] = string(body)
		}
		d.lastQuery = r.URL.RawQuery
		d.allQueries = append(d.allQueries, r.URL.RawQuery)
		route, taskRoute := d.routes[key], d.taskRoute
		d.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if session, ok := strings.CutSuffix(strings.TrimPrefix(r.URL.Path, "/api/v1/sessions/"), "/task"); ok && taskRoute && route == nil {
			serveTaskRoute(w, r, d.handler, session)
			return
		}
		if route == nil {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"not_found","code":"NOT_FOUND","message":`+jsonQuote("no route "+key)+`}`)
			return
		}
		status, out := route()
		if status < 0 {
			// Simulate a reply lost after the request reached the daemon.
			if hj, ok := w.(http.Hijacker); ok {
				conn, _, _ := hj.Hijack()
				_ = conn.Close()
			}
			return
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, out)
	})
	srv := httptest.NewServer(d.handler)
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	return d
}

func (d *taskDaemon) set(key string, status int, body string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.routes[key] = func() (int, string) { return status, body }
}

func (d *taskDaemon) setFunc(key string, fn func() (int, string)) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.routes[key] = fn
}

func (d *taskDaemon) queries() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]string(nil), d.allQueries...)
}

func (d *taskDaemon) saw(key string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, r := range d.requests {
		if r == key {
			return true
		}
	}
	return false
}

// fakeClockDeps makes Sleep advance Now, so wait loops run instantly.
func fakeClockDeps() Deps {
	now := time.Unix(1_800_000_000, 0)
	var mu sync.Mutex
	return Deps{
		ProcessAlive: func(int) bool { return true },
		Now: func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
		Sleep: func(d time.Duration) {
			mu.Lock()
			defer mu.Unlock()
			now = now.Add(d)
		},
	}
}

func decodeTaskResult(t *testing.T, out string) map[string]any {
	t.Helper()
	var res map[string]any
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("stdout is not JSON: %v\n%s", err, out)
	}
	for _, want := range []string{"status", "taskId", "sessionIds", "reason", "fix"} {
		if _, ok := res[want]; !ok {
			t.Fatalf("JSON missing %q: %s", want, out)
		}
	}
	for k := range res {
		if !slices.Contains([]string{"status", "taskId", "sessionIds", "url", "reason", "fix", "agent", "model", "effort"}, k) {
			t.Fatalf("JSON has extra key %q: %s", k, out)
		}
	}
	return res
}

func TestTaskStartWorkerSignedOutFailsWithLoginCommand(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`)
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"failed","failureCode":"auth_required","errorMessage":"Not logged in · Please run /login"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--wait", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "failed" || res["taskId"] != "repo-1" || res["fix"] != "run `claude auth login`, then retry" {
		t.Fatalf("result = %v", res)
	}
	if !strings.Contains(res["reason"].(string), "auth_required") {
		t.Fatalf("reason = %v", res["reason"])
	}
	if !reflect.DeepEqual(res["sessionIds"], []any{"repo-1"}) {
		t.Fatalf("sessionIds = %v", res["sessionIds"])
	}
	var req map[string]any
	_ = json.Unmarshal([]byte(d.bodies["POST /api/v1/orchestrators/delegate"]), &req)
	if req["projectId"] != "repo" || req["brief"] != "fix calc" {
		t.Fatalf("delegate body = %v", req)
	}
	if d.saw("POST /api/v1/orchestrators") {
		t.Fatal("--worker must not start the orchestrator")
	}
}

func TestTaskStartPreflightUnauthorizedStopsBeforeSpawning(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/agents/claude-code/probe", 200, `{"agent":{"id":"claude-code","authStatus":"unauthorized"},"supported":true,"installed":true}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "failed" || res["fix"] != "run `claude auth login`, then retry" {
		t.Fatalf("result = %v", res)
	}
	if d.saw("POST /api/v1/orchestrators/delegate") {
		t.Fatal("a signed-out agent must not get a session")
	}
}

func TestTaskStartOrchestratorSignInConflictNamesLogin(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 409, `{"error":"conflict","code":"AGENT_ACCOUNT_DEFAULT_UNUSABLE","message":"The default account is signed out"}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["fix"] != "run `claude auth login`, then retry" || !strings.Contains(res["reason"].(string), "AGENT_ACCOUNT_DEFAULT_UNUSABLE") {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskRefusedByTheTokenExitsFive(t *testing.T) {
	refused := `{"error":"forbidden","code":"GRANT_REFUSED","message":"this token is read; this needs operate"}`
	revoked := `{"error":"unauthorized","code":"AGENT_TOKEN_INVALID","message":"this agent token was revoked"}`
	chat := `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`
	archived := `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","isTerminated":true,"activity":{"state":"exited"}}}`
	terminal := `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle"}}}`
	orchestrator := map[string]string{
		"GET /api/v1/sessions/repo-orchestrator": `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`,
		"GET /api/v1/sessions/repo-orchestrator/conversation": `{"turns":[{"id":"t2","state":"completed"}],"activities":[
			{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`,
	}
	withWorker := func(worker string) map[string]string {
		routes := map[string]string{"GET /api/v1/sessions/repo-3": worker}
		for k, v := range orchestrator {
			routes[k] = v
		}
		return routes
	}
	start := []string{"task", "start", "fix calc", "--project", "repo", "--json"}
	dryRun := []string{"task", "start", "fix calc", "--project", "repo", "--dry-run"}
	status := []string{"task", "status", "repo-1", "--json"}
	wait := []string{"task", "wait", "repo-1", "--json"}
	folded := []string{"task", "status", "repo-orchestrator:t2", "--json"}
	for _, tc := range []struct {
		name        string
		ok          map[string]string
		route, body string
		args        []string
	}{
		{"start below the token level", nil, "POST /api/v1/agents/claude-code/probe", refused, start},
		{"start outside the token's projects", nil, "GET /api/v1/projects/repo", refused, start},
		{"orchestrator start refused", nil, "POST /api/v1/orchestrators", refused, start},
		{"start revoked before the orchestrator session read", map[string]string{"POST /api/v1/orchestrators": `{"orchestrator":{"id":"repo-1"}}`}, "GET /api/v1/sessions/repo-1", revoked, start},
		{"dry run outside the token's projects", nil, "GET /api/v1/projects/repo", refused, dryRun},
		{"dry run revoked before the access check", nil, "POST /api/v1/access/check", revoked, dryRun},
		{"status outside the token's projects", nil, "GET /api/v1/sessions/repo-1", refused, status},
		{"wait outside the token's projects", nil, "GET /api/v1/sessions/repo-1", refused, wait},
		{"status revoked before the conversation read", map[string]string{"GET /api/v1/sessions/repo-1": chat}, "GET /api/v1/sessions/repo-1/conversation", revoked, status},
		{"wait revoked before the conversation read", map[string]string{"GET /api/v1/sessions/repo-1": chat}, "GET /api/v1/sessions/repo-1/conversation", revoked, wait},
		{"status of an archived session revoked before the conversation read", map[string]string{"GET /api/v1/sessions/repo-1": archived}, "GET /api/v1/sessions/repo-1/conversation", revoked, status},
		{"status of a terminal session revoked before the history read", map[string]string{"GET /api/v1/sessions/repo-1": terminal}, "GET /api/v1/sessions/repo-1/history", revoked, status},
		{"status revoked before a worker read", orchestrator, "GET /api/v1/sessions/repo-3", revoked, folded},
		{"status revoked before a terminal worker's history read", withWorker(`{"session":{"id":"repo-3","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"exited"}}}`), "GET /api/v1/sessions/repo-3/history", revoked, folded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			for route, body := range tc.ok {
				d.set(route, http.StatusOK, body)
			}
			d.set(tc.route, http.StatusForbidden, tc.body)
			_, _, err := executeCLI(t, fakeClockDeps(), tc.args...)
			if got := ExitCode(err); got != exitRefused {
				t.Fatalf("exit = %d (%v), want %d", got, err, exitRefused)
			}
		})
	}
}

func TestTaskWaitRefusedFinalReadExitsFive(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		if deps.Now().Sub(start) < 10*time.Second {
			return 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"queued"}]}`
		}
		return http.StatusUnauthorized, `{"error":"unauthorized","code":"AGENT_TOKEN_INVALID","message":"this agent token was revoked"}`
	})

	_, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--timeout", "10s", "--json")
	if got := ExitCode(err); got != exitRefused {
		t.Fatalf("exit = %d (%v), want %d", got, err, exitRefused)
	}
}

func TestTaskStartOrchestratorWaitsForTheTurnToRun(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("POST /api/v1/sessions/repo-orchestrator/conversation/messages", 202, `{"turnId":"t2","state":"queued","duplicate":false}`)
	// The worker the turn started is busy too.
	d.set("GET /api/v1/sessions/repo-5", 200, `{"session":{"id":"repo-5","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("GET /api/v1/sessions/repo-5/conversation", 200, `{"turns":[{"id":"w1","state":"running"}]}`)
	deps := fakeClockDeps()
	polls := 0
	var firstRunning time.Time
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		polls++
		if polls < 3 {
			return 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"queued"}]}`
		}
		if firstRunning.IsZero() {
			firstRunning = deps.Now()
		}
		return 200, `{"turns":[{"id":"t1","state":"completed"},{"id":"t2","state":"running"}],"activities":[
			{"turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-5"}}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "start", "fix calc", "--project", "repo", "--wait", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v\n%s", ExitCode(err), err, out)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "running" || res["taskId"] != "repo-orchestrator:t2" {
		t.Fatalf("result = %v", res)
	}
	if !reflect.DeepEqual(res["sessionIds"], []any{"repo-orchestrator", "repo-5"}) {
		t.Fatalf("sessionIds = %v", res["sessionIds"])
	}
	// A running turn counts as started only after it has run for five seconds.
	if settled := deps.Now().Sub(firstRunning); settled < 5*time.Second {
		t.Fatalf("reported running %s after the turn was first seen running; want at least 5s", settled)
	}
	var msg map[string]string
	_ = json.Unmarshal([]byte(d.bodies["POST /api/v1/sessions/repo-orchestrator/conversation/messages"]), &msg)
	if msg["text"] != "fix calc" {
		t.Fatalf("message = %q; want the brief unchanged", msg["text"])
	}
	if !strings.HasPrefix(msg["clientMessageId"], "ao-task-") {
		t.Fatalf("clientMessageId = %q", msg["clientMessageId"])
	}
}

func TestTaskStartOrchestratorTerminalFallsBackToSend(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("POST /api/v1/sessions/repo-orchestrator/conversation/messages", 409, `{"error":"conflict","code":"SESSION_MODE_MISMATCH","message":"no chat conversation"}`)
	d.set("POST /api/v1/sessions/repo-orchestrator/send", 200, `{"ok":true,"sessionId":"repo-orchestrator","message":"fix calc"}`)
	t.Setenv("AO_SESSION_ID", "") // outside any Orchestrator session

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	// No recorded turns: session activity alone never confirms the brief.
	if !strings.HasPrefix(out, "task repo-orchestrator:tui-") || !strings.Contains(out, ": starting (the session is active, but no turn for this task is recorded yet") {
		t.Fatalf("stdout = %q", out)
	}
	var sent map[string]any
	_ = json.Unmarshal([]byte(d.bodies["POST /api/v1/sessions/repo-orchestrator/send"]), &sent)
	if !reflect.DeepEqual(sent, map[string]any{"message": "fix calc", "userAuthored": true}) {
		t.Fatalf("send body = %v; want what `ao send` sends outside a session", sent)
	}

	// Inside a session, the calling agent names itself instead.
	t.Setenv("AO_SESSION_ID", "other-7")
	if _, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo"); err != nil {
		t.Fatalf("inside a session: exit = %d: %v", ExitCode(err), err)
	}
	sent = nil
	d.mu.Lock()
	_ = json.Unmarshal([]byte(d.bodies["POST /api/v1/sessions/repo-orchestrator/send"]), &sent)
	d.mu.Unlock()
	if !reflect.DeepEqual(sent, map[string]any{"message": "fix calc", "senderSessionId": "other-7"}) {
		t.Fatalf("send body inside a session = %v", sent)
	}
	if d.saw("GET /api/v1/sessions/repo-orchestrator/conversation") {
		t.Fatal("a terminal session has no conversation to read")
	}
}

func TestTaskWaitNeedsInputExitsThree(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"t1","state":"running"}],"activities":[{"turnId":"t1","activityKind":"approval","status":"pending"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-3", "--json")
	if got := ExitCode(err); got != 3 {
		t.Fatalf("exit = %d (%v), want 3", got, err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "needs_input" {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskWaitTimesOutWithSignInHint(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`)
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--timeout", "30s", "--json")
	// Submitted but never confirmed: exit 4, never a retry.
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "starting" || !strings.Contains(res["reason"].(string), "timed out after 30s") || !strings.Contains(res["reason"].(string), "do not start it again") {
		t.Fatalf("result = %v", res)
	}
	if fix := res["fix"].(string); !strings.HasPrefix(fix, "follow it with `ao task wait repo-1`") || !strings.Contains(fix, "run `claude auth login` first") || strings.Contains(fix, "retry") {
		t.Fatalf("fix = %v", res["fix"])
	}
}

func TestTaskStatusDoneHumanOutput(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-1")
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	want := "task repo-1: done (the agent finished its turn)\n  sessions: repo-1\n"
	if out != want {
		t.Fatalf("stdout = %q, want %q", out, want)
	}
}

func TestTaskStatusUnknownSessionFails(t *testing.T) {
	newTaskDaemon(t)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-9", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	// The daemon's envelope (message and code) is kept after the summary.
	if res := decodeTaskResult(t, out); !strings.HasPrefix(res["reason"].(string), "session repo-9 not found: ") || !strings.Contains(res["reason"].(string), "(NOT_FOUND)") {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskStartResolvesProjectFromWorkingDirectory(t *testing.T) {
	d := newTaskDaemon(t)
	dir := t.TempDir()
	t.Chdir(dir)
	d.set("GET /api/v1/projects", 200, `{"projects":[{"id":"repo"}]}`)
	d.set("GET /api/v1/projects/repo", 200, `{"project":{"id":"repo","path":`+jsonQuote(dir)+`,"config":{"worker":{"agent":"claude-code"}}}}`)
	d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"provisioning"}}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--worker", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "starting" || res["taskId"] != "repo-1" {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskStartRejectsEmptyBrief(t *testing.T) {
	_, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "   ")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit = %d (%v), want 2", got, err)
	}
}

func TestTaskExitErrorCarriesItsCode(t *testing.T) {
	if got := ExitCode(taskExitError{code: taskExitNeedsInput, msg: "waiting"}); got != 3 {
		t.Fatalf("ExitCode(needs input) = %d, want 3", got)
	}
	if got := ExitCode(taskExitError{code: 1, msg: "failed"}); got != 1 {
		t.Fatalf("ExitCode(failed) = %d", got)
	}
}

func TestTaskWaitRestartsSettleWhenARetryTakesOver(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	start := deps.Now()
	var retrySeen time.Time
	d.setFunc("GET /api/v1/sessions/repo-1/conversation", func() (int, string) {
		if deps.Now().Sub(start) < 4*time.Second {
			return 200, `{"turns":[{"id":"t1","state":"running"}]}`
		}
		if retrySeen.IsZero() {
			retrySeen = deps.Now()
		}
		return 200, `{"turns":[{"id":"t1","state":"failed"},{"id":"t2","state":"running","retryOfTurnId":"t1"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-1", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "running" {
		t.Fatalf("result = %v", res)
	}
	if retrySeen.IsZero() {
		t.Fatal("wait returned before it ever saw the retry t2")
	}
	if settled := deps.Now().Sub(retrySeen); settled < 5*time.Second {
		t.Fatalf("retry reported started after %s; the settle time must restart for the new turn", settled)
	}
}

func TestTaskWaitDeadlineBeforeSettleIsATimeout(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"running"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--timeout", "2s", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "running" || !strings.Contains(res["reason"].(string), "only just started") {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskStatusKeepsARefusalOnAnOlderPage(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-1/conversation", func() (int, string) {
		d.mu.Lock()
		query := d.lastQuery
		d.mu.Unlock()
		if query == "beforeSequence=300" {
			return http.StatusUnauthorized, `{"error":"unauthorized","code":"AGENT_TOKEN_INVALID","message":"this agent token was revoked"}`
		}
		return 200, `{"hasMoreBefore":true,"oldestSequence":300,"turns":[{"id":"t9","state":"running"}]}`
	})

	_, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-1", "--json")
	if got := ExitCode(err); got != exitRefused {
		t.Fatalf("exit = %d (%v), want %d", got, err, exitRefused)
	}
}

func TestTaskStatusPagesBackToTheFirstTurn(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-1/conversation", func() (int, string) {
		d.mu.Lock()
		query := d.lastQuery
		d.mu.Unlock()
		if query == "beforeSequence=300" {
			return 200, `{"hasMoreBefore":false,"oldestSequence":1,"turns":[{"id":"t1","state":"failed","failureCode":"auth_required","errorMessage":"Not logged in"}]}`
		}
		return 200, `{"hasMoreBefore":true,"oldestSequence":300,"turns":[{"id":"t9","state":"running"}]}`
	})

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-1", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "failed" || res["fix"] != "run `claude auth login`, then retry" {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskStartAmbiguousProjectIsAUsageError(t *testing.T) {
	d := newTaskDaemon(t)
	dir := t.TempDir()
	t.Chdir(dir)
	d.set("GET /api/v1/projects", 200, `{"projects":[{"id":"a"},{"id":"b"}]}`)
	d.set("GET /api/v1/projects/a", 200, `{"project":{"id":"a","path":`+jsonQuote(dir)+`}}`)
	d.set("GET /api/v1/projects/b", 200, `{"project":{"id":"b","path":`+jsonQuote(dir)+`}}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--json")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit = %d (%v), want 2", got, err)
	}
	if out != "" {
		t.Fatalf("a usage error prints no JSON, got %q", out)
	}
}

func TestTaskStartRetriesALostReplyWithTheSameMessageID(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"running"}]}`)
	var ids []string
	d.setFunc("POST /api/v1/sessions/repo-orchestrator/conversation/messages", func() (int, string) {
		var msg map[string]string
		d.mu.Lock()
		_ = json.Unmarshal([]byte(d.bodies["POST /api/v1/sessions/repo-orchestrator/conversation/messages"]), &msg)
		ids = append(ids, msg["clientMessageId"])
		n := len(ids)
		d.mu.Unlock()
		if n == 1 {
			return -1, "" // drop the connection
		}
		return 202, `{"turnId":"t2","state":"running","duplicate":true}`
	})

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["taskId"] != "repo-orchestrator:t2" {
		t.Fatalf("result = %v", res)
	}
	d.mu.Lock()
	got := append([]string(nil), ids...)
	d.mu.Unlock()
	if len(got) != 2 || got[0] != got[1] || got[0] == "" {
		t.Fatalf("client message ids = %v; want the retry to reuse the first id", got)
	}
}

func TestTaskStartUnconfirmedDeliveryHasNoTaskID(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("POST /api/v1/sessions/repo-orchestrator/conversation/messages", -1, "")

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["taskId"] != "" || !strings.Contains(res["reason"].(string), "client message id ao-task-") ||
		res["fix"] != "check `ao session history repo-orchestrator` before starting the task again, so it is not sent twice" {
		t.Fatalf("result = %v", res)
	}
}

func TestExitCodeKeepsOtherExitErrorsAtOne(t *testing.T) {
	// Re-run this test binary as a helper that exits 2, so the check needs no
	// POSIX shell (the native E2E job also runs on Windows).
	if os.Getenv("AO_TASK_TEST_EXIT_HELPER") == "1" {
		os.Exit(2)
	}
	helper := exec.Command(os.Args[0], "-test.run=^TestExitCodeKeepsOtherExitErrorsAtOne$")
	helper.Env = append(os.Environ(), "AO_TASK_TEST_EXIT_HELPER=1")
	err := helper.Run()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 2 {
		t.Fatalf("setup: %v", err)
	}
	if got := ExitCode(fmt.Errorf("codex login failed: %w", err)); got != 1 {
		t.Fatalf("ExitCode(wrapped exec.ExitError) = %d, want 1", got)
	}
}

func TestTaskStatusPagesBackWhileThePageSplitsTheTurn(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-7", 200, `{"session":{"id":"repo-7","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-7/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)
	var pages []string
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		d.mu.Lock()
		query := d.lastQuery
		d.mu.Unlock()
		pages = append(pages, query)
		switch query {
		case "beforeSequence=300":
			// Older rows of the same turn, including the worker it spawned.
			return 200, `{"hasMoreBefore":true,"oldestSequence":100,"turns":[{"id":"t2","state":"running"}],"activities":[
				{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-7"}}]}`
		case "beforeSequence=100":
			return 200, `{"hasMoreBefore":true,"oldestSequence":40,"turns":[{"id":"t1","state":"completed"}]}`
		case "":
			return 200, `{"hasMoreBefore":true,"oldestSequence":300,"turns":[{"id":"t2","state":"running"}]}`
		}
		t.Errorf("unexpected page %q", query)
		return 500, `{}`
	})

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); !reflect.DeepEqual(res["sessionIds"], []any{"repo-orchestrator", "repo-7"}) {
		t.Fatalf("result = %v", res)
	}
	if want := []string{"", "beforeSequence=300", "beforeSequence=100"}; !reflect.DeepEqual(pages, want) {
		t.Fatalf("pages read = %q; want %q (stop once the earlier turn t1 is loaded)", pages, want)
	}
}

func TestTaskStartWithNoRegisteredProjectIsAUsageError(t *testing.T) {
	d := newTaskDaemon(t)
	t.Chdir(t.TempDir())
	d.set("GET /api/v1/projects", 200, `{"projects":[]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--json")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit = %d (%v), want 2", got, err)
	}
	if out != "" || !strings.Contains(err.Error(), "ao project add --path <repo>") {
		t.Fatalf("stdout = %q, err = %v", out, err)
	}
}

func TestTaskWaitTimeoutWhileProvisioningDoesNotBlameSignIn(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"provisioning"}}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--timeout", "10s", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	res := decodeTaskResult(t, out)
	if fix := res["fix"].(string); strings.Contains(fix, "signed in") || !strings.Contains(res["reason"].(string), "workspace setup had not finished") {
		t.Fatalf("result = %v", res)
	}
}

// Work then the prompt is reported as started, never done: the work may predate
// the brief, and a terminal session cannot confirm completion.
func TestTaskWaitTerminalWorkThenPromptIsStartedNotDone(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.setFunc("GET /api/v1/sessions/repo-orchestrator", func() (int, string) {
		state := "waiting_input"
		if elapsed := deps.Now().Sub(start); elapsed >= time.Second && elapsed < 3*time.Second {
			state = "active"
		}
		return 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"` + state + `"}}}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "running" || !strings.Contains(res["reason"].(string), "does not report whether this task is done") {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskWaitTerminalPromptOnlySaysSoOnTimeout(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orchestrator", "--timeout", "10s", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	res := decodeTaskResult(t, out)
	if !strings.Contains(res["reason"].(string), "the terminal session has not shown the task yet") || strings.Contains(res["fix"].(string), "signed in") {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskStartWorkerRetriesALostReplyWithTheSameRequestID(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"provisioning"}}`)
	var ids []string
	d.setFunc("POST /api/v1/orchestrators/delegate", func() (int, string) {
		var req map[string]string
		d.mu.Lock()
		_ = json.Unmarshal([]byte(d.bodies["POST /api/v1/orchestrators/delegate"]), &req)
		ids = append(ids, req["clientRequestId"])
		n := len(ids)
		d.mu.Unlock()
		if n == 1 {
			return -1, ""
		}
		return 202, `{"ok":true,"workerId":"repo-1"}`
	})

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["taskId"] != "repo-1" {
		t.Fatalf("result = %v", res)
	}
	d.mu.Lock()
	got := append([]string(nil), ids...)
	d.mu.Unlock()
	if len(got) != 2 || got[0] != got[1] || !strings.HasPrefix(got[0], "ao-task-") {
		t.Fatalf("client request ids = %v; want the retry to reuse the first id", got)
	}
}

func TestTaskStartTerminalDeliveryUnconfirmedPointsAtTheTerminal(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-1","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","url":"https://orchestrator.inc/open/session/repo/repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle"}}}`)
	d.set("POST /api/v1/sessions/repo-1/conversation/messages", 409, `{"error":"conflict","code":"SESSION_MODE_MISMATCH","message":"no chat conversation"}`)
	d.set("POST /api/v1/sessions/repo-1/send", 409, `{"error":"conflict","code":"SESSION_DELIVERY_UNCONFIRMED","message":"Message was written to the terminal but the agent did not start a turn"}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	// Typed but unsubmitted: delivered, not confirmed, so exit 4 and no resend.
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	res := decodeTaskResult(t, out)
	if !strings.HasPrefix(res["taskId"].(string), "repo-1:tui-") || !strings.Contains(res["reason"].(string), "do not start the task again") ||
		!strings.Contains(res["fix"].(string), "submit the brief waiting in its terminal") || !strings.Contains(res["fix"].(string), "run `claude auth login` first") ||
		res["url"] != "https://orchestrator.inc/open/session/repo/repo-1" {
		t.Fatalf("result = %v", res)
	}
	if want := map[string]any{"value": "claude-code", "source": ""}; !reflect.DeepEqual(res["agent"], want) || res["model"] == nil || res["effort"] == nil {
		t.Fatalf("agent, model and effort = %v, %v, %v; want agent %v and model and effort present", res["agent"], res["model"], res["effort"], want)
	}

	// With --wait the same instructions come back at once: a wait would only
	// replace them, and waiting does not submit the brief.
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--wait", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("--wait: exit = %d (%v), want 4", got, err)
	}
	if res := decodeTaskResult(t, out); !strings.Contains(res["fix"].(string), "submit the brief waiting in its terminal") {
		t.Fatalf("--wait: result = %v", res)
	}
}

// A lost reply on the terminal /send keeps the timestamped task id and says
// not to resend: the brief may have been delivered.
func TestTaskStartTerminalSendLostReplyKeepsTheTaskID(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-1","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","url":"https://orchestrator.inc/open/session/repo/repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle"}}}`)
	d.set("POST /api/v1/sessions/repo-1/conversation/messages", 409, `{"error":"conflict","code":"SESSION_MODE_MISMATCH","message":"no chat conversation"}`)
	var sendMu sync.Mutex
	sends := 0
	d.setFunc("POST /api/v1/sessions/repo-1/send", func() (int, string) {
		sendMu.Lock()
		sends++
		sendMu.Unlock()
		return -1, "" // reply lost
	})

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--wait", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	res := decodeTaskResult(t, out)
	if !strings.HasPrefix(res["taskId"].(string), "repo-1:tui-") || !strings.Contains(res["reason"].(string), "do not start it again") || !strings.Contains(res["fix"].(string), "ao session history repo-1") ||
		res["url"] != "https://orchestrator.inc/open/session/repo/repo-1" {
		t.Fatalf("result = %v", res)
	}
	sendMu.Lock()
	defer sendMu.Unlock()
	if sends != 1 {
		t.Fatalf("terminal send attempted %d times; it has no client id, so it must not be retried", sends)
	}
}

// A terminal orchestrator that was just started gets its boot time before the
// A terminal orchestrator whose agent records no turns cannot confirm the
// brief from activity alone: working then back at the prompt may be other work.
// The wait ends unconfirmed (exit 4), never "running".
func TestTaskStartTerminalOrchestratorWithoutHistoryStaysUnconfirmed(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("POST /api/v1/sessions/repo-orchestrator/conversation/messages", 409, `{"error":"conflict","code":"SESSION_MODE_MISMATCH","message":"no chat conversation"}`)
	d.set("POST /api/v1/sessions/repo-orchestrator/send", 200, `{"ok":true,"sessionId":"repo-orchestrator","message":"fix calc"}`)
	reads := 0
	d.setFunc("GET /api/v1/sessions/repo-orchestrator", func() (int, string) {
		d.mu.Lock()
		reads++
		state := "waiting_input"
		if reads <= 2 {
			state = "active"
		}
		d.mu.Unlock()
		return 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"` + state + `"}}}`
	})
	t.Setenv("AO_SESSION_ID", "")

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--wait", "--timeout", "10s", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4: activity alone must not confirm a terminal orchestrator task", got, err)
	}
	if res := decodeTaskResult(t, out); res["status"] == "running" || res["status"] == "done" {
		t.Fatalf("result = %v", res)
	}
}

// needs_input exits 3 through the real entrypoint and is not reported as a CLI
// usage error, while a real usage error still is.
func TestTaskNeedsInputIsNotAUsageErrorEvent(t *testing.T) {
	const usageEvent = "POST /internal/telemetry/cli-usage-error"
	d := newTaskDaemon(t)
	d.set(usageEvent, 204, ``)
	d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"t1","state":"running"}],"activities":[{"turnId":"t1","activityKind":"approval","status":"pending"}]}`)

	out, _, err := executeCLIRoot(t, fakeClockDeps(), "task", "wait", "repo-3", "--json")
	if got := ExitCode(err); got != 3 {
		t.Fatalf("exit = %d (%v), want 3", got, err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "needs_input" {
		t.Fatalf("result = %v", res)
	}
	if d.saw(usageEvent) {
		t.Fatal("needs_input was reported as a CLI usage error")
	}

	// Control: the same harness does see the event for a real usage error.
	_, _, err = executeCLIRoot(t, fakeClockDeps(), "task", "status", "bad id")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("usage error exit = %d (%v), want 2", got, err)
	}
	if !d.saw(usageEvent) {
		t.Fatal("a usage error should still be reported as one")
	}
}

func TestTaskUnknownSubcommandIsAUsageError(t *testing.T) {
	_, _, err := executeCLI(t, fakeClockDeps(), "task", "statuz", "repo-1")
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit = %d (%v), want 2", got, err)
	}
	if !strings.Contains(err.Error(), `unknown command "statuz"`) {
		t.Fatalf("err = %v", err)
	}
	out, _, err := executeCLI(t, fakeClockDeps(), "task")
	if err != nil || !strings.Contains(out, "Exit codes: 0 started") {
		t.Fatalf("bare `ao task`: err = %v, out = %q", err, out)
	}
}

// A wait that runs out while the task is still queued must not look like a
// failure: the task is accepted and will run, and a retry would send it twice.
func TestTaskWaitTimeoutWhileQueuedExitsFour(t *testing.T) {
	const usageEvent = "POST /internal/telemetry/cli-usage-error"
	d := newTaskDaemon(t)
	d.set(usageEvent, 204, ``)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"queued"}]}`)

	out, _, err := executeCLIRoot(t, fakeClockDeps(), "task", "wait", "repo-orchestrator:t2", "--timeout", "30s", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "queued" || !strings.Contains(res["reason"].(string), "do not start it again") ||
		res["fix"] != "wait longer with `ao task wait repo-orchestrator:t2`, or check `ao session get repo-orchestrator`" {
		t.Fatalf("result = %v", res)
	}
	if d.saw(usageEvent) {
		t.Fatal("a queued timeout was reported as a CLI usage error")
	}
}

// A one-shot read of a queued task is not a failure either; like any other
// unfinished status it exits 0.
func TestTaskStatusQueuedExitsZero(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"queued"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "queued" {
		t.Fatalf("result = %v", res)
	}
}

// An orchestrator task is not done while a worker its turn started is still
// working, and it needs input when a worker does.
func TestTaskStatusFoldsTheOrchestratorsWorkers(t *testing.T) {
	orch := `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
		{"id":"a2","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`
	worker := func(state, activity string) string {
		return `{"turns":[{"id":"w1","state":"` + state + `"}],"activities":[` + activity + `]}`
	}
	cases := []struct {
		name         string
		w3, w4       string
		wantStatus   string
		wantExit     int
		wantInReason string
	}{
		{name: "a worker still running", w3: worker("completed", ""), w4: worker("running", ""), wantStatus: "running", wantExit: 0, wantInReason: "still working: repo-4 (running)"},
		{name: "a worker needs input", w3: worker("running", `{"turnId":"w1","activityKind":"approval","status":"pending"}`), w4: worker("completed", ""), wantStatus: "needs_input", wantExit: 3, wantInReason: "worker repo-3 is waiting"},
		{name: "a worker failed", w3: worker("completed", ""), w4: `{"turns":[{"id":"w1","state":"failed","errorMessage":"tests failed"}]}`, wantStatus: "failed", wantExit: 1, wantInReason: "worker repo-4 failed: tests failed"},
		{name: "all finished", w3: worker("completed", ""), w4: worker("completed", ""), wantStatus: "done", wantExit: 0, wantInReason: "its 2 worker(s) finished"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			for _, id := range []string{"repo-orchestrator", "repo-3", "repo-4"} {
				d.set("GET /api/v1/sessions/"+id, 200, `{"session":{"id":"`+id+`","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
			}
			d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, orch)
			d.set("GET /api/v1/sessions/repo-3/conversation", 200, tc.w3)
			d.set("GET /api/v1/sessions/repo-4/conversation", 200, tc.w4)

			out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
			if got := ExitCode(err); got != tc.wantExit {
				t.Fatalf("exit = %d (%v), want %d", got, err, tc.wantExit)
			}
			res := decodeTaskResult(t, out)
			if res["status"] != tc.wantStatus || !strings.Contains(res["reason"].(string), tc.wantInReason) {
				t.Fatalf("result = %v", res)
			}
			if !reflect.DeepEqual(res["sessionIds"], []any{"repo-orchestrator", "repo-3", "repo-4"}) {
				t.Fatalf("sessionIds = %v", res["sessionIds"])
			}
		})
	}
}

func TestTaskStartAgentOrBaseWithoutWorkerIsAUsageError(t *testing.T) {
	d := newTaskDaemon(t)
	for _, args := range [][]string{{"--base", "no-such-branch"}, {"--agent", "codex"}} {
		_, _, err := executeCLI(t, fakeClockDeps(), append([]string{"task", "start", "fix calc", "--project", "repo"}, args...)...)
		if got := ExitCode(err); got != 2 || !strings.Contains(err.Error(), "apply only with --worker") {
			t.Fatalf("%v: exit = %d (%v), want usage error 2", args, got, err)
		}
	}
	if d.saw("POST /api/v1/orchestrators") {
		t.Fatal("a usage error must not start the orchestrator")
	}
}

// Asking for a named chat turn on a terminal session is a lookup failure, not
// a report of whatever the terminal is doing.
func TestTaskStatusNamedTurnOnTerminalSessionFails(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"active"}}}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-1:t1", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "failed" || !strings.Contains(res["reason"].(string), "has no chat turn t1") {
		t.Fatalf("result = %v", res)
	}
	// The bare session id still reports terminal activity.
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "status", "repo-1", "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "running" {
		t.Fatalf("bare id: err = %v, out = %s", err, out)
	}
}

// A failed turn read just before the deadline is reported as failed even when
// the optional sign-in guidance lookup runs past the deadline.
func TestTaskWaitKeepsAFailureWhenGuidanceRunsPastTheDeadline(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		if deps.Now().Sub(start) < time.Second {
			return 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"queued"}]}`
		}
		return 200, `{"turns":[{"id":"t1","state":"completed"},{"id":"t2","state":"failed","failureCode":"auth_required","errorMessage":"Not logged in"}]}`
	})
	d.setFunc("GET /api/v1/agents/auth-plans", func() (int, string) {
		time.Sleep(1200 * time.Millisecond) // longer than the 1s left
		return 200, `{"plans":[{"agentId":"claude-code","displayCommand":"claude auth login"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--timeout", "2s", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1 (the failure that was read)", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "failed" || !strings.Contains(res["reason"].(string), "auth_required") {
		t.Fatalf("result = %v", res)
	}
}

// Exit 4 must match a read made at the end of the wait: a queued turn that was
// cancelled during the last sleep is reported as failed, not "will run".
func TestTaskWaitRereadsAQueuedTaskBeforeExitFour(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		if deps.Now().Sub(start) < 10*time.Second {
			return 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"queued"}]}`
		}
		return 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"cancelled"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--timeout", "10s", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "failed" || !strings.Contains(res["reason"].(string), "cancelled") {
		t.Fatalf("result = %v", res)
	}
}

// A worker is read at its latest turn: follow-up work the orchestrator sent it
// after its first turn keeps the task running, and an approval on that work
// makes the task need input.
func TestTaskStatusReadsAWorkersLatestTurn(t *testing.T) {
	orch := `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`
	cases := []struct {
		name, worker string
		wantStatus   string
		wantExit     int
	}{
		{name: "follow-up turn running", worker: `{"turns":[{"id":"w1","state":"completed"},{"id":"w2","state":"running"}]}`, wantStatus: "running", wantExit: 0},
		{name: "follow-up turn waiting on an approval", worker: `{"turns":[{"id":"w1","state":"completed"},{"id":"w2","state":"running"}],"activities":[{"turnId":"w2","activityKind":"approval","status":"pending"}]}`, wantStatus: "needs_input", wantExit: 3},
		{name: "follow-up turn finished", worker: `{"turns":[{"id":"w1","state":"completed"},{"id":"w2","state":"completed"}]}`, wantStatus: "done", wantExit: 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			for _, id := range []string{"repo-orchestrator", "repo-3"} {
				d.set("GET /api/v1/sessions/"+id, 200, `{"session":{"id":"`+id+`","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
			}
			d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, orch)
			d.set("GET /api/v1/sessions/repo-3/conversation", 200, tc.worker)

			out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
			if got := ExitCode(err); got != tc.wantExit {
				t.Fatalf("exit = %d (%v), want %d", got, err, tc.wantExit)
			}
			if res := decodeTaskResult(t, out); res["status"] != tc.wantStatus {
				t.Fatalf("result = %v", res)
			}
		})
	}
}

// A retried orchestrator turn that succeeded is not failed by the worker an
// earlier, superseded attempt started; the earlier worker stays in sessionIds.
func TestTaskStatusRetrySupersedesAnEarlierAttemptsFailedWorker(t *testing.T) {
	d := newTaskDaemon(t)
	for _, id := range []string{"repo-orchestrator", "repo-3", "repo-4"} {
		d.set("GET /api/v1/sessions/"+id, 200, `{"session":{"id":"`+id+`","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	}
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[
		{"id":"t1","state":"failed","errorMessage":"rate limited"},
		{"id":"t2","state":"completed","retryOfTurnId":"t1"}],"activities":[
		{"id":"a1","turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
		{"id":"a2","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`)
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"w1","state":"failed","errorMessage":"tests failed"}]}`)
	d.set("GET /api/v1/sessions/repo-4/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t1", "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v), want 0", ExitCode(err), err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "done" {
		t.Fatalf("result = %v", res)
	}
	if !reflect.DeepEqual(res["sessionIds"], []any{"repo-orchestrator", "repo-3", "repo-4"}) {
		t.Fatalf("sessionIds = %v", res["sessionIds"])
	}
}

// An earlier attempt's worker that cannot be read may still be working, so the
// task is not reported done even though the retry and its worker finished.
func TestTaskStatusUnreadEarlierWorkerKeepsTheTaskRunning(t *testing.T) {
	d := newTaskDaemon(t)
	for _, id := range []string{"repo-orchestrator", "repo-4"} {
		d.set("GET /api/v1/sessions/"+id, 200, `{"session":{"id":"`+id+`","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	}
	d.set("GET /api/v1/sessions/repo-3", 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[
		{"id":"t1","state":"failed"},
		{"id":"t2","state":"completed","retryOfTurnId":"t1"}],"activities":[
		{"id":"a1","turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
		{"id":"a2","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`)
	d.set("GET /api/v1/sessions/repo-4/conversation", 200, `{"turns":[{"id":"w1","state":"completed"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t1", "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v), want 0", ExitCode(err), err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "running" || !strings.Contains(res["reason"].(string), "repo-3 (could not be read") {
		t.Fatalf("result = %v", res)
	}
}

// A worker's running turn with a pending approval is reported as needs_input
// even when a queued follow-up turn comes after it.
func TestTaskStatusWorkerApprovalBeforeAQueuedFollowUp(t *testing.T) {
	d := newTaskDaemon(t)
	for _, id := range []string{"repo-orchestrator", "repo-3"} {
		d.set("GET /api/v1/sessions/"+id, 200, `{"session":{"id":"`+id+`","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	}
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[
		{"id":"w1","state":"running"},
		{"id":"w2","state":"queued"}],"activities":[
		{"id":"p1","turnId":"w1","activityKind":"approval","status":"pending"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if got := ExitCode(err); got != 3 {
		t.Fatalf("exit = %d (%v), want 3", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "needs_input" || !strings.Contains(res["reason"].(string), "repo-3") {
		t.Fatalf("result = %v", res)
	}
	// The fix names the worker to answer, not the orchestrator in sessionIds[0].
	// It then says how to keep following the original task.
	if fix := res["fix"].(string); !strings.HasPrefix(fix, "answer the pending request in session repo-3 ") || !strings.HasSuffix(fix, "`ao task wait repo-orchestrator:t2`") {
		t.Fatalf("fix = %q; want it to name worker repo-3, then `ao task wait repo-orchestrator:t2`", fix)
	}
}

// A task waiting on its own session's approval names that session in fix.
func TestTaskNeedsInputFixNamesTheSession(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-3/conversation", 200, `{"turns":[{"id":"t1","state":"running"}],"activities":[{"turnId":"t1","activityKind":"approval","status":"pending"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-3", "--json")
	if got := ExitCode(err); got != 3 {
		t.Fatalf("exit = %d (%v), want 3", got, err)
	}
	if res := decodeTaskResult(t, out); !strings.Contains(res["fix"].(string), "session repo-3") {
		t.Fatalf("result = %v", res)
	}
}

// An orchestrator that accepted the message without a turn id may still run
// the task: the result must not read as "nothing was created".
func TestTaskStartAcceptedWithoutTurnIDSaysCheckBeforeResending(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("POST /api/v1/sessions/repo-orchestrator/conversation/messages", 202, `{"state":"queued","duplicate":false}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["taskId"] != "" || !strings.Contains(res["reason"].(string), "may still run") ||
		res["fix"] != "check `ao session history repo-orchestrator` before starting the task again, so it does not run twice" {
		t.Fatalf("result = %v", res)
	}
}

// Cancelling during the final queued re-read is an interrupted wait, not exit 4
// from the stale queued observation.
func TestTaskWaitCancelledDuringTheFinalReadIsInterrupted(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		if deps.Now().Sub(start) >= 5*time.Second {
			cancel() // the caller gives up during the final read
		}
		return 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"queued"}]}`
	})

	c := &commandContext{deps: deps.withDefaults()}
	res := c.waitTask(ctx, taskResult{TaskID: "repo-orchestrator:t2"}, 5*time.Second, false)
	if !res.waitInterrupted || res.waitTimedOut || res.Status != taskStatusQueued || res.TaskID != "repo-orchestrator:t2" || !strings.Contains(res.Reason, "do not start it again") {
		t.Fatalf("result = %+v; want an interrupted wait for the known task id, not exit 4 from a stale reading", res)
	}
}

// A transient status-read failure (503) right after a worker task is created
// keeps its task id and does not end `start --wait`; the next read succeeds.
func TestTaskStartWaitRetriesATransientReadFailure(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
	reads := 0
	d.setFunc("GET /api/v1/sessions/repo-1", func() (int, string) {
		reads++
		if reads <= 2 {
			return 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`
		}
		return 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`
	})
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--wait", "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v), want 0", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "done" || res["taskId"] != "repo-1" {
		t.Fatalf("result = %v", res)
	}
}

// `ao task wait` keeps polling through a transient read failure, but a
// permanent lookup error (unknown session) still ends it at once.
func TestTaskWaitTransientVersusPermanentReadFailures(t *testing.T) {
	d := newTaskDaemon(t)
	reads := 0
	d.setFunc("GET /api/v1/sessions/repo-1", func() (int, string) {
		reads++
		if reads == 1 {
			return 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`
		}
		return 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`
	})
	d.set("GET /api/v1/sessions/repo-1/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "done" {
		t.Fatalf("transient: err = %v, out = %s", err, out)
	}

	out, _, err = executeCLI(t, fakeClockDeps(), "task", "wait", "repo-9", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("permanent: exit = %d (%v), want 1", got, err)
	}
	if res := decodeTaskResult(t, out); !strings.HasPrefix(res["reason"].(string), "session repo-9 not found: ") {
		t.Fatalf("permanent: result = %v", res)
	}
}

// Exit 4 needs a successful final read that still says queued; a failed final
// read is a status-read failure for the known task id.
// A failed final read is still a submitted, unconfirmed task: exit 4 with a
// check-first fix, never a failure that invites a retry.
func TestTaskWaitFailedFinalReadSaysCheckFirst(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		if deps.Now().Sub(start) >= 5*time.Second {
			return 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`
		}
		return 200, `{"turns":[{"id":"t1","state":"running"},{"id":"t2","state":"queued"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--timeout", "5s", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["taskId"] != "repo-orchestrator:t2" || !strings.Contains(res["reason"].(string), "final status read failed") || !strings.Contains(res["reason"].(string), "(TEMPORARY)") || !strings.Contains(res["reason"].(string), "do not start it again") ||
		res["fix"] != "check `ao task status repo-orchestrator:t2` before doing anything else" {
		t.Fatalf("result = %v", res)
	}
}

// A cancel during the last sleep is an interruption, not a timeout.
func TestTaskWaitCancelledDuringSleepIsInterrupted(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sleep := deps.Sleep
	deps.Sleep = func(dur time.Duration) {
		sleep(dur)
		cancel() // the caller gives up while the wait sleeps
	}
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"provisioning"}}`)

	c := &commandContext{deps: deps.withDefaults()}
	res := c.waitTask(ctx, taskResult{TaskID: "repo-1"}, time.Second, false)
	if !res.waitInterrupted || !strings.Contains(res.Reason, "the wait was interrupted") || res.TaskID != "repo-1" {
		t.Fatalf("result = %+v; want an interrupted wait, not a timeout", res)
	}
}

// After a lost reply, an API error on the retry leaves the outcome unknown,
// so the result keeps the recovery handle instead of a plain failure.
func TestTaskStartLostReplyThenAPIErrorKeepsTheRecoveryHandle(t *testing.T) {
	d := newTaskDaemon(t)
	calls := 0
	d.setFunc("POST /api/v1/orchestrators/delegate", func() (int, string) {
		calls++
		if calls == 1 {
			return -1, "" // reply lost
		}
		return 409, `{"error":"conflict","code":"CLIENT_REQUEST_INCOMPLETE","message":"request still being recorded"}`
	})

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	res := decodeTaskResult(t, out)
	if !strings.Contains(res["reason"].(string), "could not confirm that the worker started (client request id ao-task-") ||
		res["fix"] != "check `ao session ls` before starting the task again, so it does not run twice" {
		t.Fatalf("result = %v", res)
	}
}

// The project's saved orchestrator agent is not probed before the daemon names
// the running orchestrator: an existing orchestrator on a ready agent gets the
// brief even when the newly saved agent is signed out.
func TestTaskStartChecksTheRunningOrchestratorsAgentNotTheSavedOne(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/projects/repo", 200, `{"project":{"id":"repo","path":"/tmp/repo","config":{"worker":{"agent":"claude-code"},"orchestrator":{"agent":"codex"}}}}`)
	d.set("POST /api/v1/agents/codex/probe", 200, `{"agent":{"id":"codex","authStatus":"unauthorized"},"supported":true,"installed":true}`)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("POST /api/v1/sessions/repo-orchestrator/conversation/messages", 202, `{"turnId":"t2","state":"running"}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"running"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v), want 0", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["taskId"] != "repo-orchestrator:t2" {
		t.Fatalf("result = %v", res)
	}
	if d.saw("POST /api/v1/agents/codex/probe") {
		t.Fatal("the saved orchestrator agent must not be probed before the running session is known")
	}
}

// Settle time is measured from when the reading was taken: a running reading
// that started before the deadline but had not yet run for 5 s does not become
// settled because the read itself finished after the deadline.
func TestTaskWaitSettleCannotPassAfterTheDeadline(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	start := deps.Now()
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	var mu sync.Mutex
	d.setFunc("GET /api/v1/sessions/repo-orchestrator/conversation", func() (int, string) {
		mu.Lock()
		defer mu.Unlock()
		elapsed := deps.Now().Sub(start)
		if elapsed < time.Second {
			return 200, `{"turns":[{"id":"t0","state":"running"},{"id":"t2","state":"queued"}]}`
		}
		if elapsed >= 5*time.Second {
			deps.Sleep(time.Second) // this read itself runs past the 5.5 s deadline
		}
		return 200, `{"turns":[{"id":"t0","state":"completed"},{"id":"t2","state":"running"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-orchestrator:t2", "--timeout", "5500ms", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4 (not confirmed): the turn ran only 4 s before the deadline", got, err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "running" || !strings.Contains(res["reason"].(string), "only just started") {
		t.Fatalf("result = %v", res)
	}
}

// The settle clock starts when the running turn is first seen, at the end of
// that read, not when the read began.
func TestTaskWaitSettleStartsWhenRunningIsFirstSeen(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	var mu sync.Mutex
	var seenAt time.Time
	d.setFunc("GET /api/v1/sessions/repo-1/conversation", func() (int, string) {
		mu.Lock()
		defer mu.Unlock()
		if seenAt.IsZero() {
			deps.Sleep(2 * time.Second) // the first running read is slow
			seenAt = deps.Now()
		}
		return 200, `{"turns":[{"id":"t1","state":"running"}]}`
	})

	out, _, err := executeCLI(t, deps, "task", "wait", "repo-1", "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v), want 0", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "running" {
		t.Fatalf("result = %v", res)
	}
	mu.Lock()
	defer mu.Unlock()
	if settled := deps.Now().Sub(seenAt); settled < 5*time.Second {
		t.Fatalf("confirmed %s after the turn was first seen running; want at least 5s", settled)
	}
}

// A finished worker task stays done once its session is archived, as it is
// after a merge; the same holds for an orchestrator task's archived worker.
func TestTaskStatusArchivedAfterFinishingStaysDone(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"chat","provisionState":"ready","isTerminated":true,"activity":{"state":"exited"}}}`)
	d.set("GET /api/v1/sessions/repo-2/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "done" {
		t.Fatalf("worker task: err = %v, out = %s", err, out)
	}

	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-2"}}]}`)
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if err != nil {
		t.Fatalf("orchestrator task: exit = %d (%v), want 0", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "done" {
		t.Fatalf("orchestrator task: result = %v", res)
	}
}

// A worker archived before its turn finished still fails the task.
func TestTaskStatusArchivedBeforeFinishingFails(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"chat","provisionState":"ready","isTerminated":true,"activity":{"state":"exited"}}}`)
	d.set("GET /api/v1/sessions/repo-2/conversation", 200, `{"turns":[{"id":"t1","state":"running"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	if res := decodeTaskResult(t, out); !strings.Contains(res["reason"].(string), "archived before the task finished") {
		t.Fatalf("result = %v", res)
	}
}

// A task id whose turn is not in the session fails at once as not found,
// without the sign-in hint that would invite a resend.
func TestTaskWaitUnknownTurnFailsWithoutSignInHint(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t1","state":"completed"}]}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", " repo-orchestrator : t-typo ", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["taskId"] != "repo-orchestrator:t-typo" || !strings.Contains(res["reason"].(string), "not in session repo-orchestrator's history") || strings.Contains(res["fix"].(string), "auth login") {
		t.Fatalf("result = %v", res)
	}
}

// An interrupted wait prints the task id with exit 4 (submitted, do not start
// it again), not exit 1.
func TestTaskInterruptedWaitExitsFour(t *testing.T) {
	err := (&commandContext{}).writeTaskResult(NewRootCommand(Deps{}), interruptedTask(taskID{session: "repo-1"}, taskResult{Status: taskStatusRunning}), true)
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
}

// The unsupported-agent fix matches the path: --agent is only valid with
// --worker, so the orchestrator path points at the project settings.
func TestTaskUnsupportedAgentFixMatchesThePath(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/agents/claude-code/probe", 200, `{"agent":{"id":"claude-code"},"supported":false,"installed":false}`)
	// Orchestrator path, project worker agent unsupported: name that setting.
	out, _, _ := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	if fix := decodeTaskResult(t, out)["fix"].(string); !strings.Contains(fix, "ao project set-config repo --worker-agent <agent>") {
		t.Fatalf("orchestrator path fix = %q", fix)
	}
	// Worker path with --agent: fix the flag.
	out, _, _ = executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--agent", "claude-code", "--json")
	if fix := decodeTaskResult(t, out)["fix"].(string); !strings.Contains(fix, "--worker --agent <agent>") {
		t.Fatalf("worker --agent fix = %q", fix)
	}
	// Worker path without --agent: the agent came from the project setting.
	out, _, _ = executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--json")
	if fix := decodeTaskResult(t, out)["fix"].(string); !strings.Contains(fix, "set-config repo --worker-agent <agent>") {
		t.Fatalf("worker setting fix = %q", fix)
	}

	// Orchestrator path, the running orchestrator's agent unsupported: name
	// the orchestrator setting.
	d.set("GET /api/v1/projects/repo", 200, `{"project":{"id":"repo","path":"/tmp/repo","config":{"worker":{"agent":"codex"},"orchestrator":{"agent":"claude-code"}}}}`)
	d.set("POST /api/v1/agents/codex/probe", 200, `{"agent":{"id":"codex","authStatus":"authorized"},"supported":true,"installed":true}`)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	out, _, _ = executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	if fix := decodeTaskResult(t, out)["fix"].(string); !strings.Contains(fix, "set-config repo --orchestrator-agent <agent>") {
		t.Fatalf("orchestrator agent fix = %q", fix)
	}
}

// fakeNowRFC3339 is the fake clock's start (fakeClockDeps) plus d, formatted as
// the daemon formats history turn times.
func fakeNowRFC3339(d time.Duration) string {
	return time.Unix(1_800_000_000, 0).Add(d).UTC().Format(time.RFC3339Nano)
}

// A fast task on a terminal orchestrator that finished between polls reads
// done from the session's recorded history, not "never started".
func TestTaskStartTerminalOrchestratorFastTaskIsDone(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-1","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("POST /api/v1/sessions/repo-1/conversation/messages", 409, `{"error":"conflict","code":"SESSION_MODE_MISMATCH","message":"no chat conversation"}`)
	d.set("POST /api/v1/sessions/repo-1/send", 200, `{"ok":true,"sessionId":"repo-1","message":"Reply OK"}`)
	// An older turn from before the brief, then the brief's turn with its reply.
	d.set("GET /api/v1/sessions/repo-1/history", 200, `{"total":2,"offset":0,"turns":[
		{"userRequest":"Reply OK","agentResponse":"OK","at":"`+fakeNowRFC3339(time.Second)+`"},
		{"userRequest":"earlier work","agentResponse":"done earlier","at":"`+fakeNowRFC3339(-time.Hour)+`"}]}`)
	t.Setenv("AO_SESSION_ID", "")

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "Reply OK", "--project", "repo", "--wait", "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v), want 0", ExitCode(err), err)
	}
	res := decodeTaskResult(t, out)
	if res["status"] != "done" || !strings.HasPrefix(res["taskId"].(string), "repo-1:tui-") {
		t.Fatalf("result = %v", res)
	}
	// A later status read of the same task id stays done.
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "status", res["taskId"].(string), "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "done" {
		t.Fatalf("status after completion: err = %v, out = %s", err, out)
	}
}

// A turn recorded before the brief was sent is not the task: the status
// falls back to the session's activity until the brief's turn appears.
func TestTaskStatusTerminalTaskIgnoresTurnsBeforeTheSend(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-1/history", 200, `{"total":1,"offset":0,"turns":[
		{"userRequest":"earlier work","agentResponse":"done earlier","at":"`+fakeNowRFC3339(-time.Hour)+`"}]}`)
	id := fmt.Sprintf("repo-1:tui-%d", time.Unix(1_800_000_000, 0).UnixMilli())

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", id, "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v), want 0", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "starting" {
		t.Fatalf("result = %v; an older turn must not count as this task", res)
	}
}

// A --worker task on a terminal session reads done after it finishes, and
// running while its turn is active without a reply.
func TestTaskStatusTerminalWorkerFromHistory(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("GET /api/v1/sessions/repo-2/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"sleep 20","agentResponse":"","at":"`+fakeNowRFC3339(0)+`"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "running" {
		t.Fatalf("while working: err = %v, out = %s", err, out)
	}

	d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-2/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"sleep 20","agentResponse":"slept","at":"`+fakeNowRFC3339(0)+`"}]}`)
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "done" {
		t.Fatalf("after finishing: err = %v, out = %s", err, out)
	}
}

// An orchestrator task's terminal worker is read at its latest recorded turn.
func TestTaskStatusFoldsATerminalWorkersHistory(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	// The worker sits at its prompt so activity cannot decide the result:
	// only which turn is read can.
	d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	history := func(latestReply string) string {
		return `{"total":2,"offset":0,"turns":[
		{"userRequest":"follow-up","agentResponse":"` + latestReply + `","at":"` + fakeNowRFC3339(0) + `"},
		{"userRequest":"write tests","agentResponse":"wrote them","at":"` + fakeNowRFC3339(-time.Minute) + `"}]}`
	}
	d.set("GET /api/v1/sessions/repo-3/history", 200, history(""))
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "running" {
		t.Fatalf("latest turn without a reply: err = %v, out = %s (the first turn's reply must not decide)", err, out)
	}

	d.set("GET /api/v1/sessions/repo-3/history", 200, history("fixed"))
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "done" {
		t.Fatalf("latest turn replied: err = %v, out = %s", err, out)
	}
}

func terminalTaskID() string {
	return fmt.Sprintf("repo-1:tui-%d", time.Unix(1_800_000_000, 0).UnixMilli())
}

// Earlier work recorded just before the send (inside any skew window) is not
// the task's turn.
func TestTaskStatusTerminalTaskIgnoresWorkJustBeforeTheSend(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-1/history", 200, `{"total":1,"offset":0,"turns":[
		{"userRequest":"earlier work","agentResponse":"done earlier","at":"`+fakeNowRFC3339(-time.Second)+`"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", terminalTaskID(), "--json")
	if err != nil || decodeTaskResult(t, out)["status"] == "done" {
		t.Fatalf("err = %v, out = %s; work from 1 s before the send must not confirm the task", err, out)
	}
}

// A terminal task whose turn is older than the newest history page is found by
// paging back to the send boundary, not by taking the oldest loaded turn.
func TestTaskStatusTerminalTaskPagesBackToTheSendBoundary(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"active"}}}`)
	var newest []string
	for k := 0; k < 50; k++ { // 50 later turns, all after the task's turn
		newest = append(newest, `{"userRequest":"later `+strconv.Itoa(k)+`","agentResponse":"","at":"`+fakeNowRFC3339(time.Duration(100-k)*time.Second)+`"}`)
	}
	d.setFunc("GET /api/v1/sessions/repo-1/history", func() (int, string) {
		d.mu.Lock()
		query := d.lastQuery
		d.mu.Unlock()
		if query == "offset=50&limit=50" {
			return 200, `{"total":52,"offset":50,"turns":[
				{"userRequest":"the task","agentResponse":"finished","at":"` + fakeNowRFC3339(time.Second) + `"},
				{"userRequest":"before","agentResponse":"old","at":"` + fakeNowRFC3339(-time.Hour) + `"}]}`
		}
		return 200, `{"total":52,"offset":0,"turns":[` + strings.Join(newest, ",") + `]}`
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", terminalTaskID(), "--json")
	if err != nil || decodeTaskResult(t, out)["status"] != "done" {
		t.Fatalf("err = %v, out = %s; want the task's own (finished) turn, found by paging back", err, out)
	}
	// The older page must actually be read (skipping it would still read done,
	// because later turns exist).
	if !d.saw("GET /api/v1/sessions/repo-1/history") || !slices.Contains(d.queries(), "offset=50&limit=50") {
		t.Fatalf("queries = %v; want the older page offset=50&limit=50", d.queries())
	}
}

// A failed read of a worker's oldest turn is a read failure, never a
// substitution of a later turn.
func TestTaskStatusTerminalWorkerOldestTurnReadFailure(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-2/history", func() (int, string) {
		d.mu.Lock()
		query := d.lastQuery
		d.mu.Unlock()
		if query == "offset=50&limit=1" {
			return 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`
		}
		return 200, `{"total":51,"offset":0,"turns":[{"userRequest":"later","agentResponse":"done later","at":"` + fakeNowRFC3339(0) + `"}]}`
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit = %d (%v), want 1", got, err)
	}
	if res := decodeTaskResult(t, out); !strings.Contains(res["reason"].(string), "read history of repo-2") {
		t.Fatalf("result = %v", res)
	}
}

// A recorded reply settles the turn whatever the session does next; without a
// reply, blocked is needs_input and exited is a failure.
func TestTaskStatusTerminalReplyAndActivityPrecedence(t *testing.T) {
	cases := []struct {
		activity, reply, want string
	}{
		{"blocked", "finished", "done"},
		{"active", "finished", "done"},
		{"blocked", "", "needs_input"},
		{"exited", "", "failed"},
	}
	for _, tc := range cases {
		t.Run(tc.activity+"/"+tc.want, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"`+tc.activity+`"}}}`)
			d.set("GET /api/v1/sessions/repo-2/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"task","agentResponse":"`+tc.reply+`","at":"`+fakeNowRFC3339(0)+`"}]}`)
			out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
			if res := decodeTaskResult(t, out); res["status"] != tc.want {
				t.Fatalf("result = %v, want %s", res, tc.want)
			}
		})
	}
}

// A terminal orchestrator's done names its limit: the workers it started are
// not in its history.
func TestTaskStatusTerminalOrchestratorDoneMentionsWorkers(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-1/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"task","agentResponse":"spawned a worker","at":"`+fakeNowRFC3339(time.Second)+`"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", terminalTaskID(), "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v)", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "done" || !strings.Contains(res["reason"].(string), "does not report the workers it started") {
		t.Fatalf("result = %v", res)
	}
}

// A wait in which no status read ever succeeded says the state is unknown,
// not that the task has not started.
func TestTaskWaitTimeoutWithNoSuccessfulReadSaysUnknown(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-1", "--timeout", "5s", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	if res := decodeTaskResult(t, out); !strings.Contains(res["reason"].(string), "state could not be confirmed") || strings.Contains(res["reason"].(string), "has not started") {
		t.Fatalf("result = %v", res)
	}
}

// A cancel that lands after the last poll is an interrupted wait, not a
// workspace-setup timeout.
func TestTaskWaitCancelAfterTheLastPollIsInterrupted(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	start := deps.Now()
	d.setFunc("GET /api/v1/sessions/repo-1", func() (int, string) {
		if deps.Now().Sub(start) >= 4*time.Second {
			cancel() // during the final read, after which the deadline is reached
		}
		return 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"provisioning"}}`
	})
	c := &commandContext{deps: deps.withDefaults()}
	res := c.waitTask(ctx, taskResult{TaskID: "repo-1"}, 5*time.Second, false)
	if !res.waitInterrupted || strings.Contains(res.Reason, "workspace setup had not finished") {
		t.Fatalf("result = %+v; want an interrupted wait", res)
	}
}

func fingerprintedTaskID(brief string) taskID {
	return taskID{session: "repo-1", turn: fmt.Sprintf("tui-%d-%d-%s", time.Unix(1_800_000_000, 0).UnixMilli(), len(brief), briefHash(brief))}
}

// The terminal task's turn is the brief's own turn: other work recorded after
// the send is skipped, and a sender header before the brief still matches.
func TestSelectTerminalTaskTurnMatchesTheBrief(t *testing.T) {
	since := time.Unix(1_800_000_000, 0)
	turn := func(req string, d time.Duration) domain.HandoffTurn {
		return domain.HandoffTurn{UserRequest: req, At: since.Add(d)}
	}
	turns := []domain.HandoffTurn{
		turn("Reply OK", -time.Second),                                    // same text, before the send
		turn("<task-notification>other</task-notification>", time.Second), // unrelated, after
		turn("[from repo-9]\nReply OK", 2*time.Second),                    // the brief, with a sender header
	}
	if got := selectTerminalTaskTurn(turns, fingerprintedTaskID("Reply OK"), since); got != 2 {
		t.Fatalf("selected turn %d, want 2 (the brief's own turn)", got)
	}
	if got := selectTerminalTaskTurn(turns[:2], fingerprintedTaskID("Reply OK"), since); got != -1 {
		t.Fatalf("selected turn %d, want -1 while the brief's turn is not recorded", got)
	}
	if got := selectTerminalTaskTurn(turns, fingerprintedTaskID("Something else"), since); got != -1 {
		t.Fatalf("selected turn %d for an unrelated brief, want -1", got)
	}
}

// A worker read as done can get follow-up work before the pass ends; done is
// reported only when a second read agrees.
func TestTaskStatusFoldRechecksWorkersBeforeDone(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	reads := 0
	d.setFunc("GET /api/v1/sessions/repo-3/conversation", func() (int, string) {
		d.mu.Lock()
		reads++
		n := reads
		d.mu.Unlock()
		if n == 1 {
			return 200, `{"turns":[{"id":"w1","state":"completed"}]}`
		}
		return 200, `{"turns":[{"id":"w1","state":"completed"},{"id":"w2","state":"running"}]}`
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v)", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "running" || !strings.Contains(res["reason"].(string), "repo-3 (running)") {
		t.Fatalf("result = %v; want running once the recheck sees follow-up work", res)
	}
}

// History that grows between the page read and the oldest-turn read is
// unresolved, not a later turn taken for the first.
func TestTaskStatusTerminalWorkerHistoryGrowthIsUnresolved(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.setFunc("GET /api/v1/sessions/repo-2/history", func() (int, string) {
		d.mu.Lock()
		query := d.lastQuery
		d.mu.Unlock()
		if query == "offset=50&limit=1" {
			return 200, `{"total":52,"offset":50,"turns":[{"userRequest":"second","agentResponse":"done","at":"` + fakeNowRFC3339(0) + `"}]}`
		}
		return 200, `{"total":51,"offset":0,"turns":[{"userRequest":"later","agentResponse":"done later","at":"` + fakeNowRFC3339(time.Hour) + `"}]}`
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
	if err != nil {
		t.Fatalf("exit = %d (%v)", ExitCode(err), err)
	}
	if res := decodeTaskResult(t, out); res["status"] != "starting" || !strings.Contains(res["reason"].(string), "could not be located") {
		t.Fatalf("result = %v", res)
	}
}

// A start whose first status read failed synthesizes "starting"; if every
// later read fails too, the wait says the state could not be confirmed.
func TestTaskStartWaitAllReadsFailedSaysUnknown(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
	d.set("GET /api/v1/sessions/repo-1", 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--wait", "--timeout", "5s", "--json")
	if got := ExitCode(err); got != 4 {
		t.Fatalf("exit = %d (%v), want 4", got, err)
	}
	res := decodeTaskResult(t, out)
	if res["taskId"] != "repo-1" || !strings.Contains(res["reason"].(string), "state could not be confirmed") {
		t.Fatalf("result = %v", res)
	}
}

func TestTaskStartKeepsTheSessionReadBeforeAFailedStatusRead(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-1","projectId":"repo"}}`)
	d.set("POST /api/v1/sessions/repo-1/conversation/messages", 202, `{"turnId":"t1","state":"queued"}`)
	for _, args := range [][]string{{"--json"}, {"--wait", "--timeout", "5s", "--json"}} {
		reads := 0
		d.setFunc("GET /api/v1/sessions/repo-1", func() (int, string) {
			if reads++; reads == 1 {
				return 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready"}}`
			}
			return 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`
		})
		out, _, _ := executeCLI(t, fakeClockDeps(), append([]string{"task", "start", "fix calc", "-p", "repo"}, args...)...)
		if res := decodeTaskResult(t, out); res["taskId"] != "repo-1:t1" || !reflect.DeepEqual(res["agent"], map[string]any{"value": "claude-code", "source": ""}) {
			t.Fatalf("%v: result = %v", args, res)
		}
	}

	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"chat","provisionState":"ready"}}`)
	d.set("POST /api/v1/sessions/repo-1/conversation/messages", 400, `{"error":"bad_request","code":"INVALID_REQUEST","message":"refused"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "-p", "repo", "--json")
	if res := decodeTaskResult(t, out); ExitCode(err) != 1 || res["status"] != "failed" || !reflect.DeepEqual(res["agent"], map[string]any{"value": "claude-code", "source": ""}) {
		t.Fatalf("failed send: exit = %d, result = %v", ExitCode(err), res)
	}
}

func TestTaskStartWaitKeepsTheLatestSessionRead(t *testing.T) {
	pending := `{"session":{"id":"repo-1","harness":"memcode","modelPending":true,"mode":"chat","provisionState":"provisioning"}}`
	resolved := `{"session":{"id":"repo-1","harness":"memcode","model":"mem-1","mode":"chat","provisionState":"ready"}}`
	for _, tc := range []struct {
		name, conv     string
		convCode, gone int
		exit           int
	}{
		{"conversation reads fail until the deadline", `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`, 503, 0, 4},
		{"a later session read fails for good", `{"turns":[{"id":"t1","state":"queued"}]}`, 200, 3, 1},
	} {
		d := newTaskDaemon(t)
		d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
		d.set("GET /api/v1/sessions/repo-1/conversation", tc.convCode, tc.conv)
		reads := 0
		d.setFunc("GET /api/v1/sessions/repo-1", func() (int, string) {
			reads++
			switch {
			case reads == 1:
				return 200, pending
			case tc.gone > 0 && reads >= tc.gone:
				return 404, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"gone"}`
			}
			return 200, resolved
		})
		out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "-p", "repo", "--worker", "--wait", "--timeout", "5s", "--json")
		if got := ExitCode(err); got != tc.exit {
			t.Fatalf("%s: exit = %d (%v), want %d", tc.name, got, err, tc.exit)
		}
		if res := decodeTaskResult(t, out); !reflect.DeepEqual(res["model"], map[string]any{"value": "mem-1", "source": ""}) {
			t.Fatalf("%s: model = %v, want mem-1 from the last session read", tc.name, res["model"])
		}
	}
}

// A terminal brief matches only the complete recorded request: a request that
// merely contains or extends the brief is other work.
func TestTurnCarriesBriefMatchesTheCompleteBrief(t *testing.T) {
	fp := func(brief string) (int, string) { c := canonicalBrief(brief); return len(c), briefHash(c) }
	n, h := fp("Reply OK")
	for _, tc := range []struct {
		request string
		want    bool
	}{
		{"Reply OK", true},
		{"  Reply OK\n", true},
		{"[from repo-9] Reply OK", true},
		{"[from repo-9]\nReply OK", true},
		{"Do not Reply OK", false},
		{"Reply OK please", false},
		{"[from repo-9] Do not Reply OK", false},
		{"[via api-bot] Reply OK", true},
		{"[via api-bot #7] Reply OK", true},
		{"[via api-bot] Do not Reply OK", false},
	} {
		if got := turnCarriesBrief(tc.request, n, h); got != tc.want {
			t.Errorf("turnCarriesBrief(%q) = %v, want %v", tc.request, got, tc.want)
		}
	}

	// Control characters are removed by the daemon before delivery, so the
	// fingerprint is taken over the same text the recorder stores, trimmed
	// after sanitizing.
	n, h = fp("Reply\x07 OK")
	if !turnCarriesBrief("Reply OK", n, h) {
		t.Error("a brief with a control character should match its sanitized record")
	}
	n, h = fp("Reply OK \x07")
	if !turnCarriesBrief(capHookText("Reply OK \x07", maxHookInteractionLen), n, h) {
		t.Error("a brief ending in space and a control character should match its record")
	}

	// A brief longer than the recorder keeps matches the recorder's shortened
	// copy (start, marker, end), but neither a complete request that shares
	// only its start nor a copy that keeps only its start.
	long := strings.Repeat("a", 20000) + " approve"
	n, h = fp(long)
	if !turnCarriesBrief(capHookText(long, maxHookInteractionLen), n, h) {
		t.Error("a long brief should match its truncated record")
	}
	if !turnCarriesBrief(long, n, h) {
		t.Error("a long brief should match its complete record")
	}
	if turnCarriesBrief(strings.Repeat("a", 20000)+" reject!", n, h) {
		t.Error("a complete request sharing only the start must not match")
	}
	if turnCarriesBrief(capHookText(strings.Repeat("a", 20000)+" reject!", maxHookInteractionLen), n, h) {
		t.Error("a truncated request with a different end must not match")
	}
	if turnCarriesBrief(long[:16000], n, h) {
		t.Error("a copy keeping only the start must not match")
	}
	mid := strings.Repeat("a", 1024) + "approve"
	n, h = fp(mid)
	if turnCarriesBrief(strings.Repeat("a", 1024)+"reject!", n, h) {
		t.Error("a same-length request with the same 1 KiB start must not match")
	}
}

// The orchestrator-agent fix says the setting applies to new orchestrators and
// to archive the running one before retrying.
func TestTaskUnsupportedOrchestratorAgentFixSaysReplaceIt(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/projects/repo", 200, `{"project":{"id":"repo","path":"/tmp/repo","config":{"worker":{"agent":"codex"},"orchestrator":{"agent":"claude-code"}}}}`)
	d.set("POST /api/v1/agents/codex/probe", 200, `{"agent":{"id":"codex","authStatus":"authorized"},"supported":true,"installed":true}`)
	d.set("POST /api/v1/agents/claude-code/probe", 200, `{"agent":{"id":"claude-code"},"supported":false,"installed":false}`)
	d.set("POST /api/v1/orchestrators", 201, `{"orchestrator":{"id":"repo-orchestrator","projectId":"repo"}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
	out, _, _ := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--json")
	if fix := decodeTaskResult(t, out)["fix"].(string); !strings.Contains(fix, "applies to new orchestrators only") || !strings.Contains(fix, "ao session kill repo-orchestrator") {
		t.Fatalf("fix = %q", fix)
	}
}

// The second pass is judged like the first: a worker that asks for approval,
// or a current-attempt worker that fails, during the recheck decides the task.
func TestTaskStatusFoldRecheckKeepsNeedsInputAndFailures(t *testing.T) {
	for _, tc := range []struct {
		name, second, wantStatus string
		wantExit                 int
	}{
		{"needs input on the recheck", `{"turns":[{"id":"w1","state":"completed"},{"id":"w2","state":"running"}],"activities":[{"turnId":"w2","activityKind":"approval","status":"pending"}]}`, "needs_input", 3},
		{"failure on the recheck", `{"turns":[{"id":"w1","state":"completed"},{"id":"w2","state":"failed","errorMessage":"tests failed"}]}`, "failed", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
			d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
				{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
			d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"active"}}}`)
			reads := 0
			d.setFunc("GET /api/v1/sessions/repo-3/conversation", func() (int, string) {
				d.mu.Lock()
				reads++
				n := reads
				d.mu.Unlock()
				if n == 1 {
					return 200, `{"turns":[{"id":"w1","state":"completed"}]}`
				}
				return 200, tc.second
			})
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
			if got := ExitCode(err); got != tc.wantExit {
				t.Fatalf("exit = %d (%v), want %d", got, err, tc.wantExit)
			}
			if res := decodeTaskResult(t, out); res["status"] != tc.wantStatus {
				t.Fatalf("result = %v", res)
			}
		})
	}
}

// A terminal turn that ended on an error (a usage limit, a failed request)
// records no reply and leaves the agent at its prompt. Once the session has
// sat there past the settle time, the task asks for a person instead of
// reading running forever, and never invites a resend.
func TestTaskStatusTerminalTurnStoppedWithoutReplyNeedsAPerson(t *testing.T) {
	session := func(state string, lastActivity time.Duration) string {
		return `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"` + state + `","lastActivityAt":"` + fakeNowRFC3339(lastActivity) + `"}}}`
	}
	history := `{"total":1,"offset":0,"turns":[{"userRequest":"Reply OK","agentResponse":"","at":"` + fakeNowRFC3339(-2*time.Minute) + `"}]}`
	cases := []struct {
		name         string
		state        string
		lastActivity time.Duration
		want         string
	}{
		{"idle past the settle time", "idle", -time.Minute, "needs_input"},
		{"waiting for input past the settle time", "waiting_input", -time.Minute, "needs_input"},
		{"idle only just now: the reply may still be on its way", "idle", -5 * time.Second, "starting"},
		{"idle since before the turn: not this turn's stop", "idle", -3 * time.Minute, "running"},
		{"still working", "active", -time.Minute, "running"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-2", 200, session(tc.state, tc.lastActivity))
			d.set("GET /api/v1/sessions/repo-2/history", 200, history)
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
			res := decodeTaskResult(t, out)
			if res["status"] != tc.want {
				t.Fatalf("status = %v, want %s (err %v, out %s)", res["status"], tc.want, err, out)
			}
			if tc.want != "needs_input" {
				return
			}
			if ExitCode(err) != 3 {
				t.Fatalf("exit = %d, want 3", ExitCode(err))
			}
			reason, _ := res["reason"].(string)
			fix, _ := res["fix"].(string)
			if !strings.Contains(reason, "do not start it again") || !strings.Contains(fix, "ao session get repo-2") {
				t.Fatalf("reason = %q, fix = %q", reason, fix)
			}
		})
	}
}

// The same holds for an orchestrator's terminal brief, and `wait` returns as
// soon as it sees the stop instead of running into its timeout.
func TestTaskWaitTerminalOrchestratorStoppedWithoutReplyReturnsAtOnce(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle","lastActivityAt":"`+fakeNowRFC3339(-time.Minute)+`"}}}`)
	d.set("GET /api/v1/sessions/repo-1/history", 200, `{"total":1,"offset":0,"turns":[
		{"userRequest":"Reply OK","agentResponse":"","at":"`+fakeNowRFC3339(-90*time.Second)+`"}]}`)
	id := fmt.Sprintf("repo-1:tui-%d", time.Unix(1_800_000_000, 0).Add(-2*time.Minute).UnixMilli())

	deps := fakeClockDeps()
	start := deps.Now()
	out, _, err := executeCLI(t, deps, "task", "wait", id, "--json")
	if ExitCode(err) != 3 {
		t.Fatalf("exit = %d (%v), want 3; out = %s", ExitCode(err), err, out)
	}
	if res := decodeTaskResult(t, out); res["status"] != "needs_input" {
		t.Fatalf("result = %v", res)
	}
	if waited := deps.Now().Sub(start); waited > 10*time.Second {
		t.Fatalf("wait took %s on the fake clock; it should return on the first read", waited)
	}
}

// A terminal brief whose turn recorded no reply stays needs_input after the
// session records later work: the later turn is not proof the task was done.
// A brief that did reply is done whatever came after it.
func TestTaskStatusTerminalNoReplyTurnFollowedByLaterWork(t *testing.T) {
	briefAt := time.Unix(1_800_000_000, 0).Add(-2 * time.Minute)
	orchestratorID := fmt.Sprintf("repo-1:tui-%d", briefAt.Add(-time.Second).UnixMilli())
	cases := []struct {
		name, session, id, briefReply, want string
	}{
		{"worker, brief without a reply", "repo-2", "repo-2", "", "needs_input"},
		{"worker, brief replied", "repo-2", "repo-2", "done it", "done"},
		{"terminal orchestrator, brief without a reply", "repo-1", orchestratorID, "", "needs_input"},
		{"terminal orchestrator, brief replied", "repo-1", orchestratorID, "spawned a worker", "done"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/"+tc.session, 200, `{"session":{"id":"`+tc.session+`","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"waiting_input","lastActivityAt":"`+fakeNowRFC3339(-10*time.Second)+`"}}}`)
			d.set("GET /api/v1/sessions/"+tc.session+"/history", 200, `{"total":2,"offset":0,"turns":[
				{"userRequest":"continue","agentResponse":"carried on","at":"`+fakeNowRFC3339(-time.Minute)+`"},
				{"userRequest":"Reply OK","agentResponse":"`+tc.briefReply+`","at":"`+fakeNowRFC3339(-2*time.Minute)+`"}]}`)
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", tc.id, "--json")
			res := decodeTaskResult(t, out)
			if res["status"] != tc.want {
				t.Fatalf("status = %v, want %s (err %v, out %s)", res["status"], tc.want, err, out)
			}
			if tc.want != "needs_input" {
				return
			}
			if ExitCode(err) != 3 {
				t.Fatalf("exit = %d, want 3", ExitCode(err))
			}
			reason, _ := res["reason"].(string)
			fix, _ := res["fix"].(string)
			if !strings.Contains(reason, "do not start it again") || !strings.Contains(fix, "ao session get "+tc.session) {
				t.Fatalf("reason = %q, fix = %q", reason, fix)
			}
		})
	}
}

// A wait that begins while the agent has only just gone back to its prompt
// without a reply does not confirm the task as started from that: it keeps
// polling, and returns needs_input once the stop has settled.
func TestTaskWaitTerminalStopWithinSettleIsNotConfirmedAsStarted(t *testing.T) {
	d := newTaskDaemon(t)
	deps := fakeClockDeps()
	stoppedAt := deps.Now().Add(-2 * time.Second)
	d.setFunc("GET /api/v1/sessions/repo-2", func() (int, string) {
		return 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle","lastActivityAt":"` + stoppedAt.UTC().Format(time.RFC3339Nano) + `"}}}`
	})
	d.set("GET /api/v1/sessions/repo-2/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"Reply OK","agentResponse":"","at":"`+fakeNowRFC3339(-10*time.Second)+`"}]}`)
	start := deps.Now()
	out, _, err := executeCLI(t, deps, "task", "wait", "repo-2", "--json")
	if ExitCode(err) != 3 {
		t.Fatalf("exit = %d (%v), want 3; out = %s", ExitCode(err), err, out)
	}
	if res := decodeTaskResult(t, out); res["status"] != "needs_input" {
		t.Fatalf("result = %v", res)
	}
	// The stop settles 20 seconds after the agent went back to its prompt,
	// not after taskTerminalNoReplySettle, so a change to that constant is
	// caught here.
	settled := stoppedAt.Add(20 * time.Second)
	if deps.Now().Before(settled) {
		t.Fatalf("returned after %s, %s before the stop settled", deps.Now().Sub(start), settled.Sub(deps.Now()))
	}
	// Nor late: the first poll at or after the threshold returns.
	if late := deps.Now().Sub(settled); late >= taskPollInterval {
		t.Fatalf("returned %s after the stop settled; want the first poll after it (< %s)", late, taskPollInterval)
	}
}

// The no-reply stop settles exactly 20 seconds after the agent went back to
// its prompt: just before, the task still reads starting; at 20 seconds it
// reads needs_input.
func TestTaskStatusTerminalStopSettlesAtTwentySeconds(t *testing.T) {
	for _, tc := range []struct {
		since time.Duration
		want  string
	}{
		{20*time.Second - time.Millisecond, "starting"},
		{20 * time.Second, "needs_input"},
	} {
		d := newTaskDaemon(t)
		d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle","lastActivityAt":"`+fakeNowRFC3339(-tc.since)+`"}}}`)
		d.set("GET /api/v1/sessions/repo-2/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"Reply OK","agentResponse":"","at":"`+fakeNowRFC3339(-time.Minute)+`"}]}`)
		out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-2", "--json")
		if got := decodeTaskResult(t, out)["status"]; got != tc.want {
			t.Fatalf("stopped %s ago: status = %v, want %s", tc.since, got, tc.want)
		}
	}
}

// A wait that times out while the stop is still settling says so.
func TestTaskWaitTerminalStopWithinSettleTimeoutNamesIt(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-2", 200, `{"session":{"id":"repo-2","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle","lastActivityAt":"`+fakeNowRFC3339(-time.Second)+`"}}}`)
	d.set("GET /api/v1/sessions/repo-2/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"Reply OK","agentResponse":"","at":"`+fakeNowRFC3339(-10*time.Second)+`"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-2", "--timeout", "10s", "--json")
	if ExitCode(err) != 4 {
		t.Fatalf("exit = %d (%v), want 4; out = %s", ExitCode(err), err, out)
	}
	if res := decodeTaskResult(t, out); !strings.Contains(res["reason"].(string), "without a recorded reply") {
		t.Fatalf("result = %v", res)
	}
}

// A tracked terminal worker that stopped without a reply keeps its own
// recovery in the orchestrator task's result: there is no request to answer.
func TestTaskStatusWorkerStoppedWithoutReplyKeepsItsRecovery(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}}]}`)
	d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle","lastActivityAt":"`+fakeNowRFC3339(-time.Minute)+`"}}}`)
	d.set("GET /api/v1/sessions/repo-3/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"write tests","agentResponse":"","at":"`+fakeNowRFC3339(-2*time.Minute)+`"}]}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if ExitCode(err) != 3 {
		t.Fatalf("exit = %d (%v), want 3", ExitCode(err), err)
	}
	res := decodeTaskResult(t, out)
	reason, _ := res["reason"].(string)
	fix, _ := res["fix"].(string)
	if res["status"] != "needs_input" || !strings.Contains(reason, "worker repo-3: the agent stopped without replying") || strings.Contains(fix, "answer the pending request") ||
		!strings.Contains(fix, "ao session get repo-3") || !strings.Contains(fix, "ao task status repo-orchestrator:t2") {
		t.Fatalf("result = %v", res)
	}

	// A worker with a real pending approval still says to answer it.
	d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"blocked"}}}`)
	out, _, _ = executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if fix, _ := decodeTaskResult(t, out)["fix"].(string); !strings.Contains(fix, "answer the pending request in session repo-3") {
		t.Fatalf("approval fix = %q", fix)
	}
}

// selectTerminalTaskTurn picks the brief's own turn. Complete records are told
// apart by their whole text even when two briefs of the same length share a
// long preamble. Shortened records that match but differ from each other
// cannot be told apart, so none is chosen; the same brief recorded twice is
// not ambiguous.
func TestSelectTerminalTaskTurnPrefersTheBriefsOwnTurn(t *testing.T) {
	since := time.Unix(1_800_000_000, 0)
	idFor := func(brief string) taskID {
		c := canonicalBrief(brief)
		return taskID{session: "repo-1", turn: fmt.Sprintf("%s%d-%d-%s", terminalTaskTurnPrefix, since.UnixMilli(), len(c), briefHash(c))}
	}
	turns := func(requests ...string) []domain.HandoffTurn {
		out := make([]domain.HandoffTurn, len(requests))
		for i, r := range requests {
			out[i] = domain.HandoffTurn{UserRequest: r, At: since.Add(time.Duration(i+1) * time.Second)}
		}
		return out
	}

	preamble := strings.Repeat("p", 1500)
	ours, other := preamble+" approve", preamble+" reject!"
	if got := selectTerminalTaskTurn(turns(other, ours), idFor(ours), since); got != 1 {
		t.Fatalf("complete records: turn = %d, want 1 (the brief's own)", got)
	}

	// Same length, same first and last KiB, different middle: once the
	// recorder shortens both, only their middles (now cut) differ.
	// The recorder keeps about 8 KiB of each end, more than the fingerprint
	// hashes, so the copies differ inside what it keeps.
	edge := strings.Repeat("e", 2000)
	longOurs := edge + strings.Repeat("x", 20000) + edge
	longOther := edge + strings.Repeat("x", 3000) + strings.Repeat("y", 14000) + strings.Repeat("x", 3000) + edge
	cut := func(s string) string { return capHookText(s, maxHookInteractionLen) }
	if len(longOther) != len(longOurs) || cut(longOurs) == cut(longOther) {
		t.Fatalf("fixture: len %d vs %d, copies equal %v", len(longOther), len(longOurs), cut(longOurs) == cut(longOther))
	}
	if !turnCarriesBrief(cut(longOther), len(longOurs), briefHash(longOurs)) {
		t.Fatal("fixture: the other brief's shortened copy should match the fingerprint")
	}
	if got := selectTerminalTaskTurn(turns(cut(longOther), cut(longOurs)), idFor(longOurs), since); got != -1 {
		t.Fatalf("ambiguous shortened records: turn = %d, want -1 (unconfirmed)", got)
	}
	if got := selectTerminalTaskTurn(turns("other work", cut(longOurs), cut(longOurs)), idFor(longOurs), since); got != 1 {
		t.Fatalf("the same brief recorded twice: turn = %d, want 1", got)
	}
	// A complete record is the brief itself: shortened matches before it
	// that disagree with its text were another brief, so it wins over them.
	if got := selectTerminalTaskTurn(turns(cut(longOther), longOurs), idFor(longOurs), since); got != 1 {
		t.Fatalf("other brief's shortened match then complete record: turn = %d, want 1", got)
	}
	// The first record of the brief wins: a shortened record that agrees
	// with the complete one is the same brief, recorded earlier.
	if got := selectTerminalTaskTurn(turns(cut(longOther), cut(longOurs), longOurs), idFor(longOurs), since); got != 1 {
		t.Fatalf("conflicting shortened matches then complete record: turn = %d, want 1 (the brief's first record)", got)
	}
	if got := selectTerminalTaskTurn(turns(cut(longOurs), longOurs), idFor(longOurs), since); got != 0 {
		t.Fatalf("shortened then complete record of the same brief: turn = %d, want 0", got)
	}
	// A brief just under the recorder's cap: sent with the `ao send` header
	// it is shortened, typed later without it it is complete. The first
	// submission is the task's turn.
	near := strings.Repeat("n", maxHookInteractionLen-4)
	if got := selectTerminalTaskTurn(turns(cut("[from repo-9] "+near), near), idFor(near), since); got != 0 {
		t.Fatalf("header-shortened then complete record: turn = %d, want 0", got)
	}
}

// A wait that starts from a reading of an agent back at its prompt without a
// reply keeps that phase when every later read fails, instead of saying the
// task has not started.
func TestTaskWaitKeepsTheStartReadingsPhaseWhenReadsFail(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-2", 503, `{"error":"unavailable","code":"TEMPORARY","message":"try again"}`)
	c := &commandContext{deps: fakeClockDeps().withDefaults()}
	res := c.waitTask(context.Background(), taskResult{
		TaskID: "repo-2", SessionIDs: []string{"repo-2"}, Status: taskStatusStarting,
		Reason: "the agent is back at its prompt and its reply to the task has not been recorded yet (terminal session)",
		phase:  taskPhaseTerminalStopped,
	}, 10*time.Second, false)
	if !res.waitTimedOut || !strings.Contains(res.Reason, "without a recorded reply") || strings.Contains(res.Reason, "has not started yet") {
		t.Fatalf("result = %+v", res)
	}
}

// When one worker asks for approval and another stopped without a reply, the
// result names only the first as waiting for an answer and keeps the
// second's own recovery, whichever is read first.
func TestTaskStatusApprovalAndStoppedWorkersEachKeepTheirInstructions(t *testing.T) {
	for _, order := range [][2]string{{"repo-3", "repo-4"}, {"repo-4", "repo-3"}} {
		t.Run(order[0]+" first", func(t *testing.T) {
			d := newTaskDaemon(t)
			d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
			d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
				{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"`+order[0]+`"}},
				{"id":"a2","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"`+order[1]+`"}}]}`)
			// repo-3 waits for approval; repo-4 stopped without a reply.
			d.set("GET /api/v1/sessions/repo-3", 200, `{"session":{"id":"repo-3","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"blocked"}}}`)
			d.set("GET /api/v1/sessions/repo-3/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"write tests","agentResponse":"","at":"`+fakeNowRFC3339(-2*time.Minute)+`"}]}`)
			d.set("GET /api/v1/sessions/repo-4", 200, `{"session":{"id":"repo-4","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"idle","lastActivityAt":"`+fakeNowRFC3339(-time.Minute)+`"}}}`)
			d.set("GET /api/v1/sessions/repo-4/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"write docs","agentResponse":"","at":"`+fakeNowRFC3339(-2*time.Minute)+`"}]}`)
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
			if ExitCode(err) != 3 {
				t.Fatalf("exit = %d (%v), want 3", ExitCode(err), err)
			}
			res := decodeTaskResult(t, out)
			reason, _ := res["reason"].(string)
			fix, _ := res["fix"].(string)
			if !strings.Contains(reason, "worker repo-3 is waiting for your answer or approval") || strings.Contains(reason, "repo-4 is waiting") ||
				!strings.Contains(reason, "worker repo-4: the agent stopped without replying") {
				t.Fatalf("reason = %q", reason)
			}
			if !strings.Contains(fix, "answer the pending request in session repo-3") || !strings.Contains(fix, "for worker repo-4, check the session with `ao session get repo-4`") {
				t.Fatalf("fix = %q", fix)
			}
		})
	}
}

// Several workers with pending requests are all named in the fix, so each is
// answered before the task can go on.
func TestTaskStatusSeveralWorkersAskingAreAllNamedInTheFix(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orchestrator", 200, `{"session":{"id":"repo-orchestrator","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"waiting_input"}}}`)
	d.set("GET /api/v1/sessions/repo-orchestrator/conversation", 200, `{"turns":[{"id":"t2","state":"completed"}],"activities":[
		{"id":"a1","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-3"}},
		{"id":"a2","turnId":"t2","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-4"}}]}`)
	for _, w := range []string{"repo-3", "repo-4"} {
		d.set("GET /api/v1/sessions/"+w, 200, `{"session":{"id":"`+w+`","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"blocked"}}}`)
		d.set("GET /api/v1/sessions/"+w+"/history", 200, `{"total":1,"offset":0,"turns":[{"userRequest":"write tests","agentResponse":"","at":"`+fakeNowRFC3339(-2*time.Minute)+`"}]}`)
	}
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orchestrator:t2", "--json")
	if ExitCode(err) != 3 {
		t.Fatalf("exit = %d (%v), want 3", ExitCode(err), err)
	}
	fix, _ := decodeTaskResult(t, out)["fix"].(string)
	if !strings.Contains(fix, "repo-3") || !strings.Contains(fix, "repo-4") || !strings.Contains(fix, "ao task wait repo-orchestrator:t2") {
		t.Fatalf("fix = %q, want both sessions named before the wait", fix)
	}
}

// A brief whose kept start contains the marker text itself still matches its
// shortened record: the recorder's own cut is not the first marker.
func TestShortenedRecordAgreesWithMarkerTextInTheBrief(t *testing.T) {
	brief := "Plan:" + recorderTruncationMarker + strings.Repeat("x", maxHookInteractionLen) + "the end"
	record := capHookText(brief, maxHookInteractionLen)
	if strings.Count(record, recorderTruncationMarker) < 2 {
		t.Fatalf("record should keep the brief's marker text and add its own; got %d", strings.Count(record, recorderTruncationMarker))
	}
	if !shortenedRecordAgrees(record, brief) {
		t.Fatal("the brief's own shortened record does not agree with it")
	}
	if shortenedRecordAgrees(record, brief+" and more") {
		t.Fatal("a different brief agrees with the record")
	}
}

func TestTaskStartPrintsWhatItPicked(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/projects/repo", 200, `{"project":{"id":"repo","path":"/tmp/repo","config":{"agentConfig":{"effort":"high"},"worker":{"agent":"claude-code","agentConfig":{"model":"opus"}}}}}`)
	d.set("POST /api/v1/orchestrators/delegate", 202, `{"ok":true,"workerId":"repo-1"}`)
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","model":"opus","effort":"high","mode":"chat","provisionState":"provisioning"}}`)

	out, _, err := executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	want := "  sessions: repo-1\n  agent: claude-code (project worker agent)\n  model: opus (project worker model)\n  effort: high (project effort)\n"
	if !strings.HasSuffix(out, want) {
		t.Fatalf("stdout = %q, want suffix %q", out, want)
	}
	if n := strings.Count(strings.Join(d.requests, "\n"), "GET /api/v1/sessions/repo-1"); n != 1 {
		t.Fatalf("session read %d times, want 1", n)
	}

	reads := 0
	d.setFunc("GET /api/v1/sessions/repo-1", func() (int, string) {
		if reads++; reads == 1 {
			return 503, `{"error":"unavailable","code":"UNAVAILABLE","message":"down"}`
		}
		return 200, `{"session":{"id":"repo-1","harness":"claude-code","model":"opus","effort":"high","mode":"chat","provisionState":"provisioning"}}`
	})
	out, _, err = executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "--project", "repo", "--worker", "--wait", "--timeout", "5s")
	if ExitCode(err) != 4 || !strings.Contains(out, want) {
		t.Fatalf("exit = %d (%v), stdout = %q, want exit 4 and %q", ExitCode(err), err, out, want)
	}
	d.set("GET /api/v1/sessions/repo-1", 200, `{"session":{"id":"repo-1","harness":"claude-code","model":"opus","effort":"high","mode":"chat","provisionState":"provisioning"}}`)

	out, _, err = executeCLI(t, fakeClockDeps(), "task", "start", "fix calc", "-p", "repo", "--worker", "--json")
	if err != nil {
		t.Fatalf("exit = %d: %v", ExitCode(err), err)
	}
	res := decodeTaskResult(t, out)
	wantPicks := map[string]any{
		"agent":  map[string]any{"value": "claude-code", "source": "project worker agent"},
		"model":  map[string]any{"value": "opus", "source": "project worker model"},
		"effort": map[string]any{"value": "high", "source": "project effort"},
	}
	for k, want := range wantPicks {
		if !reflect.DeepEqual(res[k], want) {
			t.Errorf("JSON %s = %v, want %v", k, res[k], want)
		}
	}

	cfg := &projectConfig{
		AgentConfig:  agentConfig{Model: "sonnet"},
		Worker:       roleOverride{Agent: "claude-code", AgentConfig: agentConfig{Model: "opus", Effort: "high"}},
		Orchestrator: roleOverride{AgentConfig: agentConfig{Effort: "low"}},
	}
	cases := []struct {
		name string
		sess taskSession
		cfg  *projectConfig
		opts taskStartOptions
		want []string
	}{
		{"flag agent skips the worker role's model", taskSession{Harness: "codex", Model: "opus"}, cfg, taskStartOptions{worker: true, agent: "codex"},
			[]string{"agent: codex (--agent)", "model: opus", "effort: agent default"}},
		{"resolved agent differs from the flag", taskSession{Harness: "opencode-v2"}, cfg, taskStartOptions{worker: true, agent: "opencode"},
			[]string{"agent: opencode-v2", "model: agent default", "effort: agent default"}},
		{"project model", taskSession{Harness: "codex", Model: "sonnet"}, cfg, taskStartOptions{worker: true, agent: "codex"},
			[]string{"agent: codex (--agent)", "model: sonnet (project model)", "effort: agent default"}},
		{"an orchestrator may predate the settings, so it names no source", taskSession{Harness: "codex", Effort: "low"}, cfg, taskStartOptions{},
			[]string{"agent: codex", "model: agent default", "effort: low"}},
		{"no project config", taskSession{Harness: "codex", Model: "gpt"}, nil, taskStartOptions{},
			[]string{"agent: codex", "model: gpt", "effort: agent default"}},
		{"model still being discovered", taskSession{Harness: "memcode", ModelPending: true}, nil, taskStartOptions{},
			[]string{"agent: memcode", "model: pending", "effort: agent default"}},
	}
	for _, tc := range cases {
		agent, model, effort := taskPicks(tc.sess, tc.cfg, tc.opts)
		if got := []string{"agent: " + agent.String(), "model: " + model.String(), "effort: " + effort.String()}; !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: picks = %q, want %q", tc.name, got, tc.want)
		}
	}
}

const (
	doneOrchestrator = `{"session":{"id":"repo-orch","projectId":"repo","harness":"claude-code","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`
	doneWorker       = `{"session":{"id":"repo-w%s","projectId":"repo","harness":"codex","mode":"chat","provisionState":"ready","activity":{"state":"idle"}}}`
	spawnedW1        = `{"turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-w1"}}`
)

func doneTaskDaemon(t *testing.T, turns, activities, messages, reports string) *taskDaemon {
	t.Helper()
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-orch", 200, doneOrchestrator)
	d.set("GET /api/v1/sessions/repo-orch/conversation", 200, `{"turns":[`+turns+`],"activities":[`+activities+`],"messages":[`+messages+`]}`)
	for _, w := range []string{"1", "2"} {
		d.set("GET /api/v1/sessions/repo-w"+w, 200, strings.ReplaceAll(doneWorker, "%s", w))
		d.set("GET /api/v1/sessions/repo-w"+w+"/conversation", 200, `{"turns":[{"id":"w`+w+`t","state":"completed"}]}`)
	}
	d.setFunc("GET /api/v1/reports", func() (int, string) {
		var all, kept []map[string]any
		if err := json.Unmarshal([]byte("["+reports+"]"), &all); err != nil {
			t.Errorf("reports %q: %v", reports, err)
		}
		q, _ := url.ParseQuery(d.queries()[len(d.queries())-1])
		for _, r := range all {
			if slices.Contains(q["sessionId"], r["sessionId"].(string)) {
				kept = append(kept, r)
			}
		}
		out, _ := json.Marshal(map[string]any{"recordsDeliveredTurn": true, "reports": kept})
		return 200, string(out)
	})
	return d
}

func taskJSON(t *testing.T, out string) taskResult {
	t.Helper()
	var res taskResult
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatalf("output %q: %v", out, err)
	}
	return res
}

func TestTaskDoneRule(t *testing.T) {
	task := `{"id":"t1","state":"completed"}`
	reply := `{"id":"m1","turnId":"t1","sequence":3,"role":"assistant","text":"started a worker"}`
	answerReply := `{"id":"m2","turnId":"tD","sequence":9,"role":"assistant","text":"all done: tests pass"}`
	for _, tc := range []struct {
		name, turns, activities, messages, reports string
		want, wantReason, wantReply                string
	}{
		{
			name: "pending report", turns: task, activities: spawnedW1, messages: reply,
			reports: `{"sessionId":"repo-w1","deliveryState":"pending"}`,
			want:    taskStatusRunning, wantReason: "has not reached the orchestrator",
		},
		{
			name: "report delivered into a running turn", turns: task + `,{"id":"tD","state":"running"}`, activities: spawnedW1, messages: reply,
			reports: `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`,
			want:    taskStatusRunning, wantReason: "answering its workers' reports",
		},
		{
			name: "delivered turn done", turns: task + `,{"id":"tD","state":"completed"}`, activities: spawnedW1, messages: reply + "," + answerReply,
			reports: `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`,
			want:    taskStatusDone, wantReply: "all done: tests pass",
		},
		{
			name: "worker started by the delivered turn", turns: task + `,{"id":"tD","state":"completed"}`,
			activities: spawnedW1 + `,{"turnId":"tD","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-w2"}}`,
			messages:   reply + "," + answerReply,
			reports:    `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"},{"sessionId":"repo-w2","deliveryState":"claimed"}`,
			want:       taskStatusRunning, wantReason: "repo-w2",
		},
		{
			name: "delivered turn not visible yet", turns: task, activities: spawnedW1, messages: reply,
			reports: `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`,
			want:    taskStatusRunning, wantReason: "not visible yet",
		},
		{
			name: "abandoned report", turns: task, activities: spawnedW1, messages: reply,
			reports: `{"sessionId":"repo-w1","deliveryState":"abandoned"}`,
			want:    taskStatusDone, wantReply: "started a worker",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doneTaskDaemon(t, tc.turns, tc.activities, tc.messages, tc.reports)
			out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
			if got := taskJSON(t, out); got.Status != tc.want || !strings.Contains(got.Reason, tc.wantReason) {
				t.Fatalf("status = %+v, want %s (%q)", got, tc.want, tc.wantReason)
			}
			if tc.want != taskStatusDone {
				return
			}
			out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--json")
			if got := taskJSON(t, out); err != nil || got.Status != taskStatusDone || got.Reply != tc.wantReply {
				t.Fatalf("wait = %+v, %v; want done with reply %q", got, err, tc.wantReply)
			}
		})
	}
}

func TestTaskFailedWorkerFailsWhileAReportIsPending(t *testing.T) {
	spawned := spawnedW1 + `,{"turnId":"t1","activityKind":"ao_action","status":"completed","detail":{"action":"session.spawned","targetSessionId":"repo-w2"}}`
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawned, "", `{"sessionId":"repo-w1","deliveryState":"pending"}`)
	d.set("GET /api/v1/sessions/repo-w2/conversation", 200, `{"turns":[{"id":"w2t","state":"failed","errorMessage":"boom"}]}`)
	out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
	if got := taskJSON(t, out); got.Status != taskStatusFailed || !strings.Contains(got.Reason, "repo-w2") {
		t.Fatalf("status = %+v, want failed naming repo-w2", got)
	}
}

func TestTaskWaitUntilDoneFollowsReportDelivery(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", `{"sessionId":"repo-w1","deliveryState":"pending"}`)
	polls := 0
	d.setFunc("GET /api/v1/reports", func() (int, string) {
		polls++
		if polls < 3 {
			return 200, `{"recordsDeliveredTurn":true,"reports":[{"sessionId":"repo-w1","deliveryState":"claimed"}]}`
		}
		d.set("GET /api/v1/sessions/repo-orch/conversation", 200, `{"turns":[{"id":"t1","state":"completed"},{"id":"tD","state":"completed"}],"activities":[`+spawnedW1+`],"messages":[{"id":"m2","turnId":"tD","sequence":9,"role":"assistant","text":"\u001b[1mmerged\u001b[0m"}]}`)
		return 200, `{"recordsDeliveredTurn":true,"reports":[{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}]}`
	})
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done")
	if err != nil || !strings.Contains(out, "task repo-orch:t1: done") || !strings.HasSuffix(out, "\nmerged\n") {
		t.Fatalf("wait = %q, %v", out, err)
	}
	if !strings.Contains(strings.Join(d.queries(), " "), "sessionId=repo-w1") {
		t.Fatalf("reports were not read for the worker: %v", d.queries())
	}
}

func TestTaskDoneWaitsForBackgroundTasks(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", "")
	d.set("GET /api/v1/sessions/repo-w1/background-tasks", 200, `{"tasks":[{"description":"npm test","state":"running"}]}`)
	out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
	if got := taskJSON(t, out); got.Status != taskStatusRunning || !strings.Contains(got.Reason, "npm test") {
		t.Fatalf("status = %+v", got)
	}
	d.set("GET /api/v1/sessions/repo-w1/background-tasks", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"no catalog entry"}`)
	out, _, _ = executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
	if got := taskJSON(t, out); got.Status != taskStatusDone {
		t.Fatalf("status when an older host refuses the background-task read = %+v", got)
	}
}

func TestTaskWaitWithoutUntilDoneReadsNoReports(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", `{"sessionId":"repo-w1","deliveryState":"pending"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--json")
	if got := taskJSON(t, out); err != nil || got.Status != taskStatusDone {
		t.Fatalf("wait = %+v, %v", got, err)
	}
	if d.saw("GET /api/v1/reports") {
		t.Fatal("plain wait read the reports")
	}
}

func TestTaskWaitUntilDoneRefusals(t *testing.T) {
	t.Run("old host", func(t *testing.T) {
		d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", "")
		d.set("GET /api/v1/reports", 200, `{"reports":[{"sessionId":"repo-w1"}]}`)
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done")
		if ExitCode(err) != 1 || !strings.Contains(err.Error(), "update it") {
			t.Fatalf("err = %v", err)
		}
		out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
		if got := taskJSON(t, out); got.Status != taskStatusDone {
			t.Fatalf("status on an old host = %+v, want main's rule", got)
		}
	})
	t.Run("terminal task", func(t *testing.T) {
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:tui-1800000000000", "--until", "done")
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "chat session") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("terminal session", func(t *testing.T) {
		d := newTaskDaemon(t)
		d.set("GET /api/v1/sessions/repo-t", 200, `{"session":{"id":"repo-t","projectId":"repo","harness":"claude-code","mode":"tui","provisionState":"ready","activity":{"state":"active"}}}`)
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-t", "--until", "done")
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "chat session") {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("cloud", func(t *testing.T) {
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--host", "cloud")
		if ExitCode(err) != 2 || !strings.Contains(err.Error(), "Cloud") {
			t.Fatalf("err = %v", err)
		}
	})
}

func serveTaskRoute(w http.ResponseWriter, r *http.Request, root http.Handler, session string) {
	status, err := daemonTaskStatus(r, root, session, r.URL.Query().Get("turn"))
	var api apiResponseError
	switch {
	case errors.As(err, &api):
		envelope.WriteAPIError(w, r, api.StatusCode, "error", api.ErrorBody.Code, err.Error(), nil)
	case err != nil:
		envelope.WriteAPIError(w, r, http.StatusBadGateway, "bad_gateway", "TASK_STATUS_UNREADABLE", err.Error(), nil)
	default:
		envelope.WriteJSON(w, http.StatusOK, controllers.TaskStatusResponse(status))
	}
}

func (d *taskDaemon) count(key string) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	n := 0
	for _, r := range d.requests {
		if r == key {
			n++
		}
	}
	return n
}

const taskRouteKey = "GET /api/v1/sessions/repo-orch/task"

func TestTaskRouteRunsTheDoneRule(t *testing.T) {
	task := `{"id":"t1","state":"completed"}`
	reply := `{"id":"m1","turnId":"t1","sequence":3,"role":"assistant","text":"started a worker"}`
	answer := `{"id":"m2","turnId":"tD","sequence":9,"role":"assistant","text":"all done: tests pass"}`
	delivered := `{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`

	d := doneTaskDaemon(t, task, spawnedW1, reply, `{"sessionId":"repo-w1","deliveryState":"pending"}`)
	d.taskRoute = true
	out, _, _ := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
	if got := taskJSON(t, out); got.Status != taskStatusRunning || !strings.Contains(got.Reason, "has not reached the orchestrator") {
		t.Fatalf("status with a pending report = %+v", got)
	}
	if d.count(taskRouteKey) != 1 || !strings.Contains(strings.Join(d.queries(), " "), "turn=t1") {
		t.Fatalf("route reads = %d, queries = %v", d.count(taskRouteKey), d.queries())
	}

	d = doneTaskDaemon(t, task+`,{"id":"tD","state":"completed"}`, spawnedW1, reply+","+answer, delivered)
	d.taskRoute = true
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--json")
	if got := taskJSON(t, out); err != nil || got.Status != taskStatusDone || got.Reply != "all done: tests pass" || got.TaskID != "repo-orch:t1" {
		t.Fatalf("wait = %+v, %v", got, err)
	}
}

func TestTaskRouteDefaultsToTheLatestTaskTurn(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"},{"id":"tD","state":"running"}`, spawnedW1,
		`{"id":"u1","turnId":"t1","sequence":1,"role":"user","text":"ship it"},{"id":"u2","turnId":"tD","sequence":5,"role":"user","text":"report","clientMessageId":"report-batch:ab12"}`,
		`{"sessionId":"repo-w1","deliveryState":"acknowledged","deliveredTurnId":"tD"}`)
	got, err := daemonTaskStatus(httptest.NewRequest(http.MethodGet, "/api/v1/sessions/repo-orch/task", nil), d.handler, "repo-orch", "")
	if err != nil || got.TaskID != "repo-orch:t1" || got.Status != taskStatusRunning || !strings.Contains(got.Reason, "answering its workers' reports") {
		t.Fatalf("latest = %+v, %v", got, err)
	}
	var conv taskConversation
	if err := json.Unmarshal([]byte(`{"turns":[{"id":"t1","state":"running"},{"id":"tQ","state":"queued"},{"id":"tD","state":"queued"}],
		"messages":[{"turnId":"t1","role":"user"},{"turnId":"tQ","role":"user"},{"turnId":"tD","role":"user","clientMessageId":"report-batch:x"}]}`), &conv); err != nil {
		t.Fatal(err)
	}
	if got := conv.latestTaskTurn(); got != "t1" {
		t.Fatalf("latest with a queued follow-up = %q, want the running t1", got)
	}
	conv.Turns[0].State = "completed"
	if got := conv.latestTaskTurn(); got != "tQ" {
		t.Fatalf("latest after t1 = %q, want tQ", got)
	}

	d.setFunc("GET /api/v1/sessions/repo-orch/conversation", func() (int, string) {
		d.mu.Lock()
		query := d.lastQuery
		d.mu.Unlock()
		if query == "beforeSequence=50" {
			return 200, `{"oldestSequence":1,"turns":[{"id":"t1","state":"completed"}],"activities":[` + spawnedW1 + `],"messages":[{"id":"u1","turnId":"t1","sequence":1,"role":"user","text":"ship it"}]}`
		}
		return 200, `{"hasMoreBefore":true,"oldestSequence":50,"turns":[{"id":"tD","state":"completed"}],"messages":[{"id":"u2","turnId":"tD","sequence":50,"role":"user","text":"report","clientMessageId":"report-batch:ab12"}]}`
	})
	if got, err := daemonTaskStatus(httptest.NewRequest(http.MethodGet, "/api/v1/sessions/repo-orch/task", nil), d.handler, "repo-orch", ""); err != nil || got.TaskID != "repo-orch:t1" {
		t.Fatalf("latest behind a page of reports = %+v, %v", got, err)
	}
}

func TestTaskRouteRefusals(t *testing.T) {
	d := newTaskDaemon(t)
	d.set("GET /api/v1/sessions/repo-gone", 404, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"session not found"}`)
	d.set("GET /api/v1/sessions/repo-gone/conversation", 404, `{"error":"not_found","code":"SESSION_NOT_FOUND","message":"session not found"}`)
	d.set("GET /api/v1/sessions/repo-t", 200, `{"session":{"id":"repo-t","projectId":"repo","mode":"tui","provisionState":"ready","activity":{"state":"active"}}}`)
	d.set("GET /api/v1/sessions/repo-t/conversation", 409, `{"error":"conflict","code":"SESSION_MODE_MISMATCH","message":"terminal"}`)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/sessions/x/task", nil)
	for _, tc := range []struct {
		session, turn string
		status        int
		code          string
	}{
		{"repo-gone", "", http.StatusNotFound, "SESSION_NOT_FOUND"},
		{"repo-gone", "first", http.StatusNotFound, "SESSION_NOT_FOUND"},
		{"repo-t", "", http.StatusConflict, "SESSION_MODE_MISMATCH"},
		{"repo-t", "first", http.StatusConflict, "SESSION_MODE_MISMATCH"},
		{"repo-t", "tui-1800000000000", http.StatusConflict, "SESSION_MODE_MISMATCH"},
	} {
		_, err := daemonTaskStatus(req, d.handler, tc.session, tc.turn)
		var api interface{ APIError() (int, string, string) }
		if !errors.As(err, &api) {
			t.Fatalf("%s %q: err = %v", tc.session, tc.turn, err)
		}
		if status, code, _ := api.APIError(); status != tc.status || code != tc.code {
			t.Errorf("%s %q: %d %s, want %d %s", tc.session, tc.turn, status, code, tc.status, tc.code)
		}
	}
}

func TestTaskRouteSubReadsKeepTheCaller(t *testing.T) {
	var seen []string
	root := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.RequestURI()+" "+r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"code":"SESSION_NOT_FOUND","message":"gone"}`))
	})
	req := httptest.NewRequest(http.MethodGet, "/api/v1/sessions/repo-1/task", nil)
	req.Header.Set("Authorization", "Bearer aot_scoped")
	_, _ = daemonTaskStatus(req, root, "repo-1", "first")
	if len(seen) == 0 || seen[0] != "GET /api/v1/sessions/repo-1 Bearer aot_scoped" {
		t.Fatalf("sub-reads = %q", seen)
	}
}

func TestTaskStatusReadsOnlyTheRouteWhenItExists(t *testing.T) {
	d := newTaskDaemon(t)
	d.set(taskRouteKey, 200, `{"status":"done","taskId":"repo-orch:t1","sessionIds":["repo-orch","repo-w1"],"reason":"the orchestrator and its 1 worker(s) finished","fix":"","reply":"merged","url":"http://x/s"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--json")
	got := taskJSON(t, out)
	if err != nil || got.Status != taskStatusDone || got.Reply != "merged" || got.URL != "http://x/s" || len(got.SessionIDs) != 2 {
		t.Fatalf("wait = %+v, %v", got, err)
	}
	for _, r := range d.requests {
		if r != taskRouteKey {
			t.Fatalf("read %s besides the route: %v", r, d.requests)
		}
	}
}

func TestTaskWaitOnAnOldHostTriesTheRouteOnce(t *testing.T) {
	d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", `{"sessionId":"repo-w1","deliveryState":"pending"}`)
	polls := 0
	d.setFunc("GET /api/v1/reports", func() (int, string) {
		if polls++; polls < 3 {
			return 200, `{"recordsDeliveredTurn":true,"reports":[{"sessionId":"repo-w1","deliveryState":"claimed"}]}`
		}
		return 200, `{"recordsDeliveredTurn":true,"reports":[{"sessionId":"repo-w1","deliveryState":"abandoned"}]}`
	})
	d.set(taskRouteKey, 404, `{"error":"not_found","code":"ROUTE_NOT_FOUND","message":"GET /api/v1/sessions/repo-orch/task has no handler"}`)
	out, _, err := executeCLI(t, fakeClockDeps(), "task", "wait", "repo-orch:t1", "--until", "done", "--json")
	if got := taskJSON(t, out); err != nil || got.Status != taskStatusDone {
		t.Fatalf("wait = %+v, %v", got, err)
	}
	if n := d.count(taskRouteKey); n != 1 || polls < 3 {
		t.Fatalf("route tried %d times over %d polls, want once", n, polls)
	}
}

func TestTaskRouteKeepsAWorkerGrantRefusal(t *testing.T) {
	codes := map[bool]int{}
	for _, route := range []bool{false, true} {
		d := doneTaskDaemon(t, `{"id":"t1","state":"completed"}`, spawnedW1, "", "")
		d.taskRoute = route
		d.set("GET /api/v1/sessions/repo-w1", 403, `{"error":"forbidden","code":"GRANT_REFUSED","message":"outside this grant"}`)
		_, _, err := executeCLI(t, fakeClockDeps(), "task", "status", "repo-orch:t1", "--json")
		codes[route] = ExitCode(err)
	}
	if codes[true] != codes[false] || codes[false] == 0 {
		t.Fatalf("exit codes with and without the route = %v", codes)
	}
}
