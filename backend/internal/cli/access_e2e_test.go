package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/daemonmeta"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
)

func accessDaemon(t *testing.T) {
	t.Helper()
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv(agentTokenEnv, "")
	registry, err := access.LoadRegistry(access.TokensPath(cfg.dataDir))
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	server := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Access: registry}, httpd.ControlDeps{}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
}

func runAccess(t *testing.T, args ...string) (string, error) {
	t.Helper()
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
	return out, err
}

func TestTokenLifecycleAndGrantThroughTheRealDaemon(t *testing.T) {
	accessDaemon(t)

	out, err := runAccess(t, "whoami")
	if err != nil || !strings.Contains(out, "user") || !strings.Contains(out, "no limit") {
		t.Fatalf("whoami as the user: %q %v", out, err)
	}

	out, err = runAccess(t, "token", "create", "api-bot", "--level", "operate", "--project", "api", "--expires", "30d", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var created struct {
		Secret string
		Token  struct {
			ID    string
			Grant struct {
				Level     string
				Projects  []string
				ExpiresAt *time.Time
			}
		}
	}
	if json.Unmarshal([]byte(out), &created) != nil || !strings.HasPrefix(created.Secret, access.TokenPrefix) ||
		created.Token.Grant.Level != "operate" || len(created.Token.Grant.Projects) != 1 || created.Token.Grant.ExpiresAt == nil {
		t.Fatalf("token create: %s", out)
	}
	if out, err = runAccess(t, "token", "ls"); err != nil || !strings.Contains(out, "api-bot") || strings.Contains(out, created.Secret) {
		t.Fatalf("token ls: %q %v", out, err)
	}
	if _, err = runAccess(t, "token", "create", "100%"); err != nil {
		t.Fatal(err)
	}
	for i, c := range []struct {
		args []string
		days int
	}{{nil, 30}, {[]string{"--expires", ""}, 30}, {[]string{"--expires", "never"}, 0}} {
		name := "expiry-" + strconv.Itoa(i)
		out, err = runAccess(t, append([]string{"token", "create", name, "--json"}, c.args...)...)
		var made struct {
			Token struct {
				Grant struct{ ExpiresAt *time.Time }
			}
		}
		if err != nil || json.Unmarshal([]byte(out), &made) != nil {
			t.Fatalf("token create %v: %q %v", c.args, out, err)
		}
		at := made.Token.Grant.ExpiresAt
		switch {
		case c.days == 0 && at != nil:
			t.Errorf("--expires never: got an expiry %v", at)
		case c.days > 0 && (at == nil || time.Until(*at) < 29*24*time.Hour || time.Until(*at) > 30*24*time.Hour):
			t.Errorf("token create %v: expiry %v, want %d days from now", c.args, at, c.days)
		}
	}
	if _, err = runAccess(t, "token", "revoke", "100%"); err != nil {
		t.Errorf("a token whose name has a percent sign must be revocable by name: %v", err)
	}
	if _, err = runAccess(t, "token", "create", "bad", "--level", "admin"); err == nil {
		t.Error("an unknown level must be refused")
	}
	for _, project := range []string{"", " ", "api,"} {
		if _, err = runAccess(t, "token", "create", "blank", "--level", "operate", "--project", project); ExitCode(err) != 2 {
			t.Errorf("--project %q: exit %d, want 2: an empty project must not become every project", project, ExitCode(err))
		}
	}
	for _, span := range []string{"soon", "0d", "-1h", "300000d", "-400000d"} {
		if _, err = runAccess(t, "token", "create", "bad", "--expires", span); ExitCode(err) != 2 {
			t.Errorf("--expires %s: exit %d, want 2", span, ExitCode(err))
		}
	}

	t.Setenv(agentTokenEnv, created.Secret)
	if out, err = runAccess(t, "whoami"); err != nil || !strings.Contains(out, "token api-bot") || !strings.Contains(out, "projects: api") {
		t.Fatalf("whoami with the token: %q %v", out, err)
	}
	if _, err = runAccess(t, "token", "ls"); ExitCode(err) != exitRefused {
		t.Errorf("a token listing tokens: exit %d (%v), want %d", ExitCode(err), err, exitRefused)
	}
	if _, err = runAccess(t, "project", "ls"); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "limited to: api") {
		t.Errorf("a limited token listing every project: exit %d (%v)", ExitCode(err), err)
	}
	if _, err = runAccess(t, "call", "project.remove", "--input", `{"id":"api"}`); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "needs manage") {
		t.Errorf("call above the grant: exit %d (%v)", ExitCode(err), err)
	}
	if _, err = runAccess(t, "call", "deleteProject"); ExitCode(err) != 2 {
		t.Errorf("call of an unknown action: exit %d (%v), want 2", ExitCode(err), err)
	}
	if _, err = runAccess(t, "call", "project.get"); ExitCode(err) != 2 {
		t.Errorf("call with a missing path field: exit %d (%v), want 2", ExitCode(err), err)
	}
	for _, tc := range [][2]string{
		{"automation.list", `null`}, {"project.get", `[]`}, {"project.get", `{"id":"api"`},
		{"project.get", `{"id":"api"} {"id":"web"}`}, {"project.get", `{"id":"api"} }`},
	} {
		if _, err = runAccess(t, "call", tc[0], "--input", tc[1]); ExitCode(err) != 2 {
			t.Errorf("call %s --input %s: exit %d (%v), want 2", tc[0], tc[1], ExitCode(err), err)
		}
	}
	var apiErr apiResponseError
	if _, err = runAccess(t, "call", "project.get", "--input", `{"id":"api"}`); !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusNotImplemented {
		t.Errorf("an allowed call must reach its handler (501 with no project service), got %v", err)
	}
	if out, err = runAccess(t, "actions", "ls"); err != nil || !strings.Contains(out, "project.remove") || !strings.Contains(out, "manage") || !strings.Contains(out, "orchestrator.spawn") {
		t.Errorf("actions ls: %q %v", out, err)
	}
	if out, err = runAccess(t, "actions", "show", "session.spawn"); err != nil || !strings.Contains(out, `"projectId"`) {
		t.Errorf("actions show: %q %v", out, err)
	}

	t.Setenv(agentTokenEnv, "")
	if _, err = runAccess(t, "token", "revoke", "api-bot"); err != nil {
		t.Fatal(err)
	}
	if _, err = runAccess(t, "token", "revoke", "api-bot"); err == nil {
		t.Error("revoking twice must fail")
	}
	t.Setenv(agentTokenEnv, created.Secret)
	if _, err = runAccess(t, "whoami"); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "AGENT_TOKEN_INVALID") {
		t.Errorf("a revoked token: exit %d (%v)", ExitCode(err), err)
	}
}

func TestTriageSnapshotPresentsTheAgentToken(t *testing.T) {
	var seen string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r.Header.Get("Authorization")
		_, _ = io.WriteString(w, `{"sessions":[]}`)
	}))
	t.Cleanup(server.Close)
	address, _ := url.Parse(server.URL)
	port, _ := strconv.Atoi(address.Port())
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv(agentTokenEnv, access.TokenPrefix+"feed")
	if err := (&commandContext{deps: Deps{}.withDefaults()}).triageSessions(context.Background(), port, io.Discard); err != nil {
		t.Fatal(err)
	}
	if seen != "Bearer "+access.TokenPrefix+"feed" {
		t.Errorf("the snapshot read sessions with Authorization %q: every request to the daemon must present the agent token", seen)
	}
}

func TestActionRequestSplitsInput(t *testing.T) {
	spawn := accessActionDTO{ID: "session.send", Method: http.MethodPost, Path: "/api/v1/sessions/{sessionId}/send",
		Parameters: []map[string]any{{"name": "sessionId", "in": "path"}}, Body: map[string]any{"type": "object"}}
	path, body, err := actionRequest(spawn, map[string]any{"sessionId": "api 1", "message": "hi"})
	if err != nil || path != "/api/v1/sessions/api%201/send" {
		t.Fatalf("path %q err %v", path, err)
	}
	if fields, _ := body.(map[string]any); len(fields) != 1 || fields["message"] != "hi" {
		t.Errorf("body %v", body)
	}

	list := accessActionDTO{ID: "session.list", Method: http.MethodGet, Path: "/api/v1/sessions",
		Parameters: []map[string]any{{"name": "project", "in": "query"}, {"name": "active", "in": "query"}}}
	path, body, err = actionRequest(list, map[string]any{"project": "api", "active": true})
	if err != nil || path != "/api/v1/sessions?active=true&project=api" || body != nil {
		t.Errorf("list: %q %v %v", path, body, err)
	}
	if _, _, err = actionRequest(list, map[string]any{"projct": "api"}); ExitCode(err) != 2 {
		t.Errorf("an unknown field on a GET: %v", err)
	}

	interrupt := accessActionDTO{ID: "session.interrupt", Method: http.MethodPost, Path: "/api/v1/sessions/{sessionId}/stop-turn",
		Parameters: []map[string]any{{"name": "sessionId", "in": "path"}}}
	if _, body, err = actionRequest(interrupt, map[string]any{"sessionId": "api-1"}); err != nil || body == nil {
		t.Errorf("a POST with no body schema must still send an empty object: %v %v", body, err)
	}
}

func TestSessionWaitExitCodes(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	states := map[string][]string{"api-1": {"active", "active", "waiting_input"}, "api-2": {"active", "idle"}, "api-3": {"active"}, "api-4": {"active"}, "fresh": {"idle"}, "broken": {"idle"}, "recovering": {"idle"}, "gone": {"idle"}, "stuck": {"idle"}, "failed-start": {"idle"}, "silent": {"idle"}, "no-record": {"active", "idle"}, "flaky": {"active", "active", "idle"}, "down": {"active"}}
	polls := map[string]int{}
	created := time.Date(2026, 11, 23, 11, 59, 50, 0, time.UTC)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimPrefix(r.URL.Path, "/api/v1/sessions/")
		if session, isHistory := strings.CutSuffix(id, "/history"); isHistory {
			total := 1
			if session == "fresh" || session == "no-record" {
				total = 0
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"turns": []any{}, "total": total})
			return
		}
		sequence, ok := states[id]
		if !ok {
			http.NotFound(w, r)
			return
		}
		if id == "down" && polls[id] >= 1 {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"error":"internal","code":"STORE_FAILED","message":"the store failed"}`)
			return
		}
		if id == "flaky" && polls[id] == 1 {
			polls[id]++
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":"unavailable","code":"DAEMON_STARTING","message":"the daemon is starting"}`)
			return
		}
		state := sequence[min(polls[id], len(sequence)-1)]
		polls[id]++
		session := map[string]any{"id": id, "url": "https://orchestrator.inc/open/session/p/" + id, "status": "working", "createdAt": created, "activity": map[string]any{"state": state}}
		switch {
		case id == "broken":
			session["provisionState"] = "failed"
		case id == "recovering" && polls[id] <= 2:
			session["statusReadiness"] = "checking"
		case id == "recovering":
			session["statusReadiness"] = "ready"
		case id == "gone":
			session["statusReadiness"], session["isTerminated"] = "unavailable", true
		case id == "stuck":
			session["statusReadiness"] = "unavailable"
		case id == "failed-start":
			session["provisionState"], session["isTerminated"] = "failed", true
		case id == "silent":
			session["status"] = "no_signal"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"session": session})
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)

	clock := time.Date(2026, 11, 23, 12, 0, 0, 0, time.UTC)
	deps := func() Deps {
		return Deps{
			ProcessAlive: func(int) bool { return true },
			Now:          func() time.Time { return clock },
			Sleep:        func(d time.Duration) { clock = clock.Add(d) },
		}
	}
	out, _, err := executeCLI(t, deps(), "session", "wait", "api-1", "--json")
	var result sessionWaitResult
	if ExitCode(err) != exitNeedsInput || json.Unmarshal([]byte(out), &result) != nil || result.State != "needs_input" || result.WaitedSeconds != 4 {
		t.Errorf("a session that asks: exit %d, out %s", ExitCode(err), out)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "api-3", "api-2"); err != nil || !strings.Contains(out, "api-2: idle") {
		t.Errorf("the first settled session must win: %q %v", out, err)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "api-3", "--timeout", "6s"); ExitCode(err) != exitTimedOut || !strings.Contains(out, "still working") {
		t.Errorf("a timeout: exit %d, out %q", ExitCode(err), out)
	}
	for _, age := range []time.Duration{10 * time.Second, time.Hour} {
		clock = created.Add(age)
		if out, _, err = executeCLI(t, deps(), "session", "wait", "fresh", "--json"); err != nil || json.Unmarshal([]byte(out), &result) != nil || result.State != "idle" || result.WaitedSeconds != 120 {
			t.Errorf("a %s old session with no turn yet must be watched for the startup window: %s %v", age, out, err)
		}
	}
	clock = created.Add(time.Hour)
	if out, _, err = executeCLI(t, deps(), "session", "wait", "api-3", "--timeout", "3s", "--interval", "1h", "--json"); ExitCode(err) != exitTimedOut ||
		json.Unmarshal([]byte(out), &result) != nil || !result.TimedOut || result.WaitedSeconds != 3 || result.URL != "https://orchestrator.inc/open/session/p/api-3" {
		t.Errorf("an interval above the timeout must not outlast it: exit %d, out %s", ExitCode(err), out)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "api-3", "api-4", "--timeout", "6s", "--json"); ExitCode(err) != exitTimedOut ||
		json.Unmarshal([]byte(out), &result) != nil || result.SessionID != "api-3, api-4" || strings.Contains(out, `"url"`) {
		t.Errorf("a timeout on two sessions must name both: exit %d, out %s", ExitCode(err), out)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "broken"); ExitCode(err) != 1 || !strings.Contains(out, "broken: failed") {
		t.Errorf("a session that failed to start: exit %d, out %q, want exit 1", ExitCode(err), out)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "recovering", "--json"); err != nil || json.Unmarshal([]byte(out), &result) != nil || result.State != "idle" || result.WaitedSeconds != 4 {
		t.Errorf("an activity the daemon has not verified after a restart must not settle the wait: %s %v", out, err)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "gone"); ExitCode(err) != 1 || !strings.Contains(out, "gone: terminated after 0s") {
		t.Errorf("a terminated session settles whatever its readiness and must not read as finished: exit %d, out %q", ExitCode(err), out)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "stuck"); ExitCode(err) != 1 || !strings.Contains(out, "stuck: unverified after 0s") {
		t.Errorf("a session the daemon could not verify must fail at once: exit %d, out %q", ExitCode(err), out)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "no-record", "--json"); err != nil || json.Unmarshal([]byte(out), &result) != nil || result.State != "idle" || result.WaitedSeconds != 2 {
		t.Errorf("a session the wait saw working settles when it goes idle, also when the daemon records no turns for its agent: %s %v", out, err)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "flaky"); err != nil || !strings.Contains(out, "flaky: idle") {
		t.Errorf("one failed check in the middle of a wait, such as a daemon restart, must not end the wait: %q %v", out, err)
	}
	if _, _, err = executeCLI(t, deps(), "session", "wait", "down", "--timeout", "30m"); ExitCode(err) != 1 || !strings.Contains(err.Error(), "STORE_FAILED") {
		t.Errorf("a daemon that keeps failing must end the wait with its error, not read as a session still working: exit %d, %v", ExitCode(err), err)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "failed-start"); ExitCode(err) != 1 || !strings.Contains(out, "failed-start: failed") {
		t.Errorf("a failed start that the daemon also marked terminated: exit %d, out %q, want exit 1 and failed", ExitCode(err), out)
	}
	if out, _, err = executeCLI(t, deps(), "session", "wait", "silent"); ExitCode(err) != 1 || !strings.Contains(out, "silent: no_signal") {
		t.Errorf("a session whose agent reports no activity must not read as finished: exit %d, out %q", ExitCode(err), out)
	}
	if _, _, err = executeCLI(t, deps(), "session", "wait", "api-3", "nope"); ExitCode(err) != 1 || !strings.Contains(err.Error(), "nope: ") {
		t.Errorf("a failed read while waiting on two sessions must name the session: exit %d, err %v", ExitCode(err), err)
	}
	if _, _, err = executeCLI(t, deps(), "session", "wait"); ExitCode(err) != 2 {
		t.Errorf("no session id: exit %d, want 2", ExitCode(err))
	}
}

func TestSessionWaitWakesOnASessionChange(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	var mu sync.Mutex
	polls := 0
	changed := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.(http.Flusher).Flush()
			select {
			case <-changed:
				_, _ = io.WriteString(w, "id: 9\nevent: session_updated\ndata: {\"seq\":9,\"sessionId\":\"api-1\",\"type\":\"session_updated\",\"payload\":{\"activity\":\"idle\"}}\n\n")
				w.(http.Flusher).Flush()
			case <-r.Context().Done():
			}
			<-r.Context().Done()
		case "/api/v1/sessions/api-1":
			mu.Lock()
			polls++
			first := polls == 1
			mu.Unlock()
			state := "idle"
			if first {
				state = "active"
				time.AfterFunc(50*time.Millisecond, func() { close(changed) })
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]any{"id": "api-1", "status": "working", "activity": map[string]any{"state": state}}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	started := time.Now()
	polled := func(time.Duration) { t.Error("the wait polled instead of reading the change stream") }
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Sleep: polled}, "session", "wait", "api-1", "--interval", "1h")
	mu.Lock()
	defer mu.Unlock()
	if err != nil || !strings.Contains(out, "api-1: idle") || time.Since(started) > 5*time.Second || polls != 2 {
		t.Errorf("out %q, err %v, %d checks in %s: want the change to wake the wait, with no interval or fallback check", out, err, polls, time.Since(started))
	}
}

func TestSessionWaitReadsSessionsWhileTheStreamHangs(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/events":
			<-r.Context().Done()
		case "/api/v1/sessions/api-1":
			_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]any{"id": "api-1", "status": "idle", "activity": map[string]any{"state": "idle"}}})
		case "/api/v1/sessions/api-1/history":
			_ = json.NewEncoder(w).Encode(map[string]any{"total": 1})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	for _, limits := range [][]string{{"--interval", "100ms", "--timeout", "30s"}, {"--interval", "1h", "--timeout", "3s"}} {
		started := time.Now()
		out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"session", "wait", "api-1"}, limits...)...)
		if err != nil || !strings.Contains(out, "api-1: idle") || time.Since(started) > 5*time.Second {
			t.Errorf("%v: out %q, err %v after %s: a stream that never answers must not hold the first check", limits, out, err, time.Since(started))
		}
	}
}

func TestSessionWaitRechecksWhatTheStreamDoesNotReportAtTheInterval(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	var mu sync.Mutex
	reads, histories := 0, 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		case "/api/v1/sessions/api-1/history":
			mu.Lock()
			histories++
			total := min(histories-1, 1)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"total": total})
		case "/api/v1/sessions/api-1":
			mu.Lock()
			reads++
			n := reads
			mu.Unlock()
			readiness := "ready"
			switch n {
			case 1:
				readiness = "checking"
			case 2:
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = io.WriteString(w, `{"error":"internal","code":"STORE_FAILED","message":"the store failed"}`)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]any{"id": "api-1", "status": "idle", "statusReadiness": readiness, "activity": map[string]any{"state": "idle"}}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	polled := func(time.Duration) { t.Error("the wait polled instead of reading the change stream") }
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Sleep: polled}, "session", "wait", "api-1", "--interval", "100ms", "--timeout", "5s")
	if err != nil || !strings.Contains(out, "api-1: idle") {
		t.Errorf("out %q, err %v: a status check, a failed read and a first turn filling an empty history send no stream event, so the wait must re-check them at --interval", out, err)
	}
}

func TestSendWaitRechecksATurnThatEndsWithoutAnActivityChange(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	var mu sync.Mutex
	sent, reads := false, 0
	idleSince := time.Now().Add(-time.Hour).UTC()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /api/v1/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		case "POST /api/v1/sessions/api-1/send":
			mu.Lock()
			sent = true
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		case "GET /api/v1/sessions/api-1/history":
			_ = json.NewEncoder(w).Encode(map[string]any{"total": 1})
		case "GET /api/v1/sessions/api-1":
			mu.Lock()
			at := idleSince
			if sent {
				if reads++; reads > 1 {
					at = time.Now().UTC()
				}
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]any{
				"id": "api-1", "status": "idle", "statusReadiness": "ready",
				"activity": map[string]any{"state": "idle", "lastActivityAt": at},
			}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	polled := func(time.Duration) { t.Error("the wait polled instead of reading the change stream") }
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, Sleep: polled}, "send", "--session", "api-1", "--message", "run the tests", "--wait", "--timeout", "5s")
	if err != nil || !strings.Contains(out, "api-1: idle") {
		t.Errorf("out %q, err %v: a turn that only moves the activity time sends no stream event, so send --wait must re-check it at the interval", out, err)
	}
}

func TestSendWaitIgnoresTheStateFromBeforeTheMessage(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	created := time.Date(2026, 11, 23, 9, 0, 0, 0, time.UTC)
	idleSince, picksUp, finishes := created.Add(time.Hour), created.Add(3*time.Hour+3*time.Second), created.Add(3*time.Hour+5*time.Second)
	type observed struct {
		state string
		at    time.Time
	}
	afterSend := []observed{{"idle", idleSince}, {"idle", idleSince}, {"active", picksUp}, {"idle", finishes}}
	sent, polls, daemonFails, unverified, busy, turns := false, 0, false, false, false, 1
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /api/v1/sessions/api-1/send":
			sent = true
			w.WriteHeader(http.StatusNoContent)
		case "GET /api/v1/sessions/api-1/history":
			_ = json.NewEncoder(w).Encode(map[string]any{"turns": []any{}, "total": turns})
		case "GET /api/v1/sessions/api-1":
			if sent && daemonFails {
				http.Error(w, `{"message":"storage is busy","code":"STORAGE_BUSY"}`, http.StatusInternalServerError)
				return
			}
			now := observed{"idle", idleSince}
			if busy {
				now.state = "active"
			}
			if sent {
				now = afterSend[min(polls, len(afterSend)-1)]
				polls++
			}
			readiness := "ready"
			if unverified && now.at.Equal(idleSince) {
				readiness = "unavailable"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]any{
				"id": "api-1", "status": "idle", "createdAt": created, "statusReadiness": readiness,
				"activity": map[string]any{"state": now.state, "lastActivityAt": now.at},
			}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	clock := created.Add(3 * time.Hour)
	deps := Deps{
		ProcessAlive: func(int) bool { return true },
		Now:          func() time.Time { return clock },
		Sleep:        func(d time.Duration) { clock = clock.Add(d) },
	}

	if out, _, err := executeCLI(t, deps, "session", "wait", "api-1"); err != nil || !strings.Contains(out, "api-1: idle after 0s") {
		t.Fatalf("a plain wait settles on the current state: %q %v", out, err)
	}
	for _, timeout := range []string{"0s", "-5s"} {
		if _, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--wait", "--timeout", timeout); ExitCode(err) != 2 || sent {
			t.Fatalf("--wait --timeout %s must be refused before the message is sent: exit %d, sent %v", timeout, ExitCode(err), sent)
		}
	}
	out, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--wait")
	if err != nil || !sent || !strings.Contains(out, "api-1: idle after 6s") {
		t.Errorf("send --wait must wait for the turn the message starts: sent %v, out %q, err %v", sent, out, err)
	}
	if !strings.HasPrefix(out, "Orchestrator accepted the message for api-1; delivery to the agent is not confirmed.\n") {
		t.Errorf("send --wait must report acceptance before the wait result: out %q", out)
	}
	if polls != len(afterSend) {
		t.Errorf("polls after the send = %d, want %d: the idle state from before the message must not count", polls, len(afterSend))
	}
	sent, polls, turns = false, 0, 0
	clock = created.Add(3 * time.Hour)
	if out, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--wait"); err != nil || !strings.Contains(out, "api-1: idle after 6s") {
		t.Errorf("send --wait must not hold a finished turn for the startup window when the session has no history: %q %v", out, err)
	}
	turns = 1
	sent, polls, unverified = false, 0, true
	clock = created.Add(3 * time.Hour)
	if out, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--wait"); err != nil || !strings.Contains(out, "api-1: idle after 6s") {
		t.Errorf("send --wait to a session the daemon could not verify must wait for the new turn: %q %v", out, err)
	}
	sent, unverified, daemonFails = false, false, true
	if _, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--wait"); ExitCode(err) != 1 || !sent ||
		!strings.Contains(err.Error(), "the message was sent") || !strings.Contains(err.Error(), "STORAGE_BUSY") {
		t.Errorf("a failure after delivery must say the message was sent: sent %v, exit %d, err %v", sent, ExitCode(err), err)
	}
	sent, daemonFails, busy = false, false, true
	if _, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--wait"); ExitCode(err) != 1 || sent || !strings.Contains(err.Error(), "was not sent") {
		t.Errorf("--wait on a session that is mid-turn must be refused before sending: exit %d, sent %v, err %v", ExitCode(err), sent, err)
	}
	if _, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--wait"); ExitCode(err) != 2 {
		t.Errorf("--wait with no message must be a usage error before the daemon is asked anything: exit %d, err %v", ExitCode(err), err)
	}
	sent, busy = false, false
	if _, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--timeout", "30s"); ExitCode(err) != 2 || sent {
		t.Errorf("--timeout without --wait: exit %d, sent %v, want a usage error before sending", ExitCode(err), sent)
	}
	if _, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--steer", "--recover-only", "--client-message-id", "m-1", "--wait"); ExitCode(err) != 2 {
		t.Errorf("--wait with --recover-only: exit %d, want 2", ExitCode(err))
	}
}

func TestSendWaitExitsOneWhenTheTurnFails(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	created := time.Date(2026, 11, 23, 9, 0, 0, 0, time.UTC)
	before, picksUp, fails := created.Add(time.Hour), created.Add(time.Hour+time.Minute), created.Add(time.Hour+2*time.Minute)
	type observed struct {
		state, turnError string
		at               time.Time
	}
	afterSend := []observed{{"idle", "old failure", before}, {"active", "", picksUp}, {"idle", "Insufficient balance", fails}}
	sent, polls := false, 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /api/v1/sessions/api-1/send":
			sent, polls = true, 0
			w.WriteHeader(http.StatusNoContent)
		case "GET /api/v1/sessions/api-1/history":
			_ = json.NewEncoder(w).Encode(map[string]any{"total": 1, "turns": []any{map[string]any{
				"userRequest": "run the tests", "agentResponse": "(turn failed: Insufficient balance)", "unfinished": true}}})
		case "GET /api/v1/sessions/api-1":
			now := observed{"idle", "old failure", before}
			if sent {
				now = afterSend[min(polls, len(afterSend)-1)]
				polls++
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]any{
				"id": "api-1", "status": "idle", "createdAt": created, "lastTurnError": now.turnError,
				"activity": map[string]any{"state": now.state, "lastActivityAt": now.at},
			}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	clock := created.Add(2 * time.Hour)
	deps := Deps{
		ProcessAlive: func(int) bool { return true },
		Now:          func() time.Time { return clock },
		Sleep:        func(d time.Duration) { clock = clock.Add(d) },
	}

	out, _, err := executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--wait", "--json")
	var result sendResult
	if ExitCode(err) != 1 || json.Unmarshal([]byte(out), &result) != nil || result.Wait == nil || result.Wait.State != "turn_failed" || result.Reply != "" {
		t.Fatalf("send --wait --json on a failed turn: exit %d, out %s", ExitCode(err), out)
	}
	if polls != len(afterSend) || !strings.Contains(err.Error(), "the agent's turn in api-1 failed: Insufficient balance") || strings.Contains(err.Error(), "old failure") {
		t.Errorf("the failure from before the message must not count, and the error must carry the new one: polls %d, err %v", polls, err)
	}
	sent = false
	if out, _, err = executeCLI(t, deps, "send", "--session", "api-1", "--message", "run the tests", "--wait"); ExitCode(err) != 1 || !strings.Contains(out, "api-1: turn_failed after") {
		t.Errorf("send --wait on a failed turn: exit %d, out %q", ExitCode(err), out)
	}
	if out, _, err = executeCLI(t, deps, "session", "wait", "api-1"); ExitCode(err) != 1 || !strings.Contains(out, "api-1: turn_failed after 0s") {
		t.Errorf("session wait on a session whose latest turn failed: exit %d, out %q", ExitCode(err), out)
	}
	if got := settledState(sessionDTO{Mode: "tui", LastTurnError: "a Chat turn from before the switch", Activity: sessionActivity{State: "idle"}}); got != "idle" {
		t.Errorf("a Terminal session must settle idle even when an older daemon still reports a Chat failure: %q", got)
	}
}

func TestSendSteerWaitFollowsTheQueuedTurn(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	created := time.Date(2026, 11, 23, 9, 0, 0, 0, time.UTC)
	busySince, earlierEnds, picksUp, finishes := created.Add(time.Hour), created.Add(time.Hour+time.Minute),
		created.Add(time.Hour+time.Minute+time.Second), created.Add(time.Hour+2*time.Minute)
	type observed struct {
		state, queuedTurn string
		at                time.Time
	}
	for _, tc := range []struct {
		name         string
		outcome      string
		turnID       string
		observations []observed
		wantReply    string
		wantCode     int
		wantPolls    int
	}{
		{"queued then completed", "sent", "turn-b", []observed{{"idle", "queued", earlierEnds}, {"active", "running", picksUp}, {"active", "completed", finishes}}, "queued reply", 0, 3},
		{"missing from first snapshot", "sent", "turn-b", []observed{{"idle", "", earlierEnds}, {"idle", "completed", finishes}}, "queued reply", 0, 2},
		{"batched into another turn", "sent", "turn-b", []observed{{"idle", "batched", earlierEnds}, {"active", "batched completed", finishes}}, "batched reply", 0, 2},
		{"cancelled while queued", "sent", "turn-b", []observed{{"idle", "queued", earlierEnds}, {"idle", "cancelled", finishes}}, "", 1, 2},
		{"missing receipt ID", "sent", "", nil, "", 1, 0},
		{"steered normally", "steered", "", []observed{{"idle", "", earlierEnds}}, "earlier reply", 0, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sent, polls, conversationReads := false, 0, 0
			var last observed
			var mu sync.Mutex
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				switch r.Method + " " + r.URL.Path {
				case "POST /api/v1/sessions/api-1/conversation/steer-or-send":
					sent = true
					w.WriteHeader(http.StatusAccepted)
					if tc.outcome == "steered" {
						_ = json.NewEncoder(w).Encode(map[string]any{"outcome": "steered", "providerTurnId": "p-1"})
						return
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"outcome": "sent", "turnId": tc.turnID, "state": "queued"})
				case "GET /api/v1/sessions/api-1/conversation":
					conversationReads++
					turns := []any{map[string]any{"id": "turn-a", "state": "completed"}, map[string]any{"id": "turn-c", "state": "completed"}}
					response := map[string]any{
						"messages": []any{
							map[string]any{"id": "reply-a", "turnId": "turn-a", "role": "assistant", "sequence": 1, "text": "earlier reply"},
							map[string]any{"id": "reply-b", "turnId": "turn-b", "role": "assistant", "sequence": 2, "text": "queued reply"},
							map[string]any{"id": "reply-c", "turnId": "turn-c", "role": "assistant", "sequence": 3, "text": "batched reply"},
							map[string]any{"id": "reply-d", "turnId": "turn-d", "role": "assistant", "sequence": 4, "text": "unrelated later reply"},
						},
					}
					switch last.queuedTurn {
					case "":
					case "batched", "batched completed":
						state := "running"
						if last.queuedTurn == "batched completed" {
							state = "completed"
						}
						turns[1] = map[string]any{"id": "turn-c", "state": state}
						response["batchedDeliveries"] = []any{map[string]any{"turnId": "turn-b", "deliveredWithTurnId": "turn-c"}}
					default:
						turns = append(turns, map[string]any{"id": "turn-b", "state": last.queuedTurn})
					}
					response["turns"] = turns
					_ = json.NewEncoder(w).Encode(response)
				case "GET /api/v1/sessions/api-1/history":
					_ = json.NewEncoder(w).Encode(map[string]any{"total": 1, "turns": []any{map[string]any{"agentResponse": "earlier reply"}}})
				case "GET /api/v1/sessions/api-1":
					now := observed{"active", "", busySince}
					if sent {
						if len(tc.observations) == 0 {
							t.Error("wait started without a turn ID")
							w.WriteHeader(http.StatusInternalServerError)
							return
						}
						now = tc.observations[min(polls, len(tc.observations)-1)]
						polls++
					}
					last = now
					_ = json.NewEncoder(w).Encode(map[string]any{"session": map[string]any{
						"id": "api-1", "status": "idle", "createdAt": created,
						"activity": map[string]any{"state": now.state, "lastActivityAt": now.at},
					}})
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			writeRunFileFor(t, cfg, server)
			clock := created.Add(2 * time.Hour)
			deps := Deps{
				ProcessAlive: func(int) bool { return true },
				Now:          func() time.Time { return clock },
				Sleep:        func(d time.Duration) { clock = clock.Add(d) },
			}
			out, _, err := executeCLI(t, deps, "send", "api-1", "and the docs", "--steer", "--wait", "--timeout", "20s", "--json")
			var result sendResult
			if decodeErr := json.Unmarshal([]byte(out), &result); decodeErr != nil {
				t.Fatalf("reply %q is not JSON: %v", out, decodeErr)
			}
			mu.Lock()
			defer mu.Unlock()
			if ExitCode(err) != tc.wantCode || result.Reply != tc.wantReply || polls != tc.wantPolls {
				t.Errorf("reply %q, polls %d, error %v; want reply %q, polls %d, exit %d", result.Reply, polls, err, tc.wantReply, tc.wantPolls, tc.wantCode)
			}
			if tc.outcome == "steered" && conversationReads != 0 {
				t.Errorf("ordinary steer read %d conversations", conversationReads)
			}
		})
	}
}

func TestTokenIsNotPresentedFromInsideASession(t *testing.T) {
	cfg := setConfigEnv(t)
	var authorization, session string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization, session = r.Header.Get("Authorization"), r.Header.Get(caller.Header)
		_ = json.NewEncoder(w).Encode(map[string]any{"kind": "session", "id": session})
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	t.Setenv(agentTokenEnv, "aoa_secret")
	t.Setenv(caller.ShellTerminalEnv, "")

	t.Setenv("AO_SESSION_ID", "")
	if _, note, err := executeCLI(t, deps, "whoami"); err != nil || authorization != "Bearer aoa_secret" || note != "" {
		t.Fatalf("outside a session the token is the caller: authorization %q, note %q, err %v", authorization, note, err)
	}
	t.Setenv("AO_SESSION_ID", "api-1")
	_, note, err := executeCLI(t, deps, "whoami")
	if err != nil || authorization != "" || session != "api-1" {
		t.Errorf("inside a session the session is the caller: authorization %q, session %q, err %v", authorization, session, err)
	}
	if !strings.Contains(note, agentTokenEnv+" is set but not used") {
		t.Errorf("whoami must say that the token is not used: %q", note)
	}
	t.Setenv(caller.ShellTerminalEnv, "1")
	if _, _, err := executeCLI(t, deps, "whoami"); err != nil || authorization != "Bearer aoa_secret" {
		t.Errorf("the user's own terminal in a session presents the token: authorization %q, err %v", authorization, err)
	}
}

func TestMalformedTokenIsRefusedBeforeAnyRequest(t *testing.T) {
	cfg := setConfigEnv(t)
	asked := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/access/whoami" {
			asked++
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"kind": "user"})
	}))
	t.Cleanup(server.Close)
	writeRunFileFor(t, cfg, server)
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv(caller.ShellTerminalEnv, "")
	for _, value := range []string{`"aoa_abc"`, "Bearer aoa_abc", "abc", " "} {
		t.Setenv(agentTokenEnv, value)
		if out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "whoami"); ExitCode(err) != exitRefused || asked != 0 {
			t.Errorf("AO_TOKEN=%q must be refused before the daemon is asked: exit %d, requests %d, out %q", value, ExitCode(err), asked, out)
		}
	}
}

func TestCallGivesSetupActionsNoClientTimeout(t *testing.T) {
	for action, want := range map[string]time.Duration{"session.spawn": 0, "orchestrator.spawn": 0, "orchestrator.delegate": 0, "session.restore": 0, "session.send": commandTimeout, "project.list": commandTimeout} {
		if got := callTimeout(action); got != want {
			t.Errorf("%s: client timeout %s, want %s", action, got, want)
		}
	}
}

func TestStopPresentsTheAgentTokenAndReportsARefusal(t *testing.T) {
	cfg := setConfigEnv(t)
	d := newFakeDaemon(t, cfg, daemonmeta.ServiceName, hiddenDaemonPID, http.StatusOK)
	d.refuseShutdown.Store(true)
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv(caller.ShellTerminalEnv, "")
	t.Setenv(agentTokenEnv, "aoa_read")
	_, _, err := executeCLI(t, hiddenPIDDeps(), "stop")
	if got, _ := d.shutdownAuth.Load().(string); got != "Bearer aoa_read" {
		t.Errorf("ao stop presented %q, want the agent token", got)
	}
	if ExitCode(err) != exitRefused {
		t.Errorf("a refused stop: exit %d, want %d (%v)", ExitCode(err), exitRefused, err)
	}
}
