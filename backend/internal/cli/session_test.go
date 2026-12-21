package cli

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type sessionRequestLog struct {
	mu       sync.Mutex
	requests []string
}

const cliInvokedRequest = "POST /internal/telemetry/cli-invoked"

func requestLogEntry(r *http.Request) string {
	entry := r.Method + " " + r.URL.Path
	if r.URL.RawQuery != "" {
		entry += "?" + r.URL.RawQuery
	}
	return entry
}

func appendPrimaryRequest(dst *[]string, r *http.Request) {
	entry := requestLogEntry(r)
	if entry == cliInvokedRequest {
		return
	}
	*dst = append(*dst, entry)
}

func (l *sessionRequestLog) append(r *http.Request) {
	l.mu.Lock()
	defer l.mu.Unlock()
	appendPrimaryRequest(&l.requests, r)
}

func (l *sessionRequestLog) all() []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]string(nil), l.requests...)
}

func sessionCommandServer(t *testing.T) (*httptest.Server, *sessionRequestLog) {
	t.Helper()
	log := &sessionRequestLog{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		log.append(r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions":
			active := r.URL.Query().Get("active")
			switch active {
			case "false":
				_, _ = io.WriteString(w, `{"sessions":[`+
					sessionJSON("demo-old", "demo", "worker", "terminated", true)+`,`+
					sessionJSON("demo-orch", "demo", "orchestrator", "terminated", true)+`]}`)
			default:
				_, _ = io.WriteString(w, `{"sessions":[`+
					sessionJSON("demo-2", "demo", "orchestrator", "idle", false)+`,`+
					sessionJSON("demo-1", "demo", "worker", "working", false)+`]}`)
			}
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "working", false)+`}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/pr/claim":
			var req claimPRRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if !req.AllowTakeover {
				w.WriteHeader(http.StatusConflict)
				_, _ = io.WriteString(w, `{"error":"conflict","code":"PR_CLAIMED_BY_ACTIVE_SESSION","message":"PR is already claimed by active session demo-2 (omit --no-takeover to steal)"}`)
				return
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","prs":[{"url":`+jsonQuote(req.PR)+`,"number":142,"state":"open","ci":"passing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":true,"takenOverFrom":["demo-0"]}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/cleanup":
			_, _ = io.WriteString(w, `{"ok":true,"cleaned":["demo-old","demo-orch"],"skipped":[]}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/kill":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","freed":true}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/stop-turn":
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/restore":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","session":`+sessionJSON("demo-1", "demo", "worker", "idle", false)+`}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/exit-agent":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","session":`+sessionJSON("demo-1", "demo", "worker", "exited", false)+`}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/resume-agent":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","resumeMode":"native","session":`+sessionJSON("demo-1", "demo", "worker", "idle", false)+`}`)
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/sessions/demo-1":
			var req sessionRenameRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","displayName":`+jsonQuote(req.DisplayName)+`}`)
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/sessions/demo-2":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"bad_request","code":"ORCHESTRATOR_RENAME_UNSUPPORTED","message":"The project orchestrator cannot be renamed"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, log
}

func sessionJSON(id, project, kind, status string, terminated bool) string {
	b, _ := json.Marshal(map[string]any{
		"id":           id,
		"projectId":    project,
		"url":          "https://orchestrator.inc/open/session/" + project + "/" + id + "?host=h_1",
		"kind":         kind,
		"harness":      "codex",
		"model":        "gpt-6.1-sol",
		"effort":       "high",
		"displayName":  "Current Name",
		"activity":     map[string]any{"state": "idle", "lastActivityAt": "2026-06-02T12:00:00Z"},
		"isTerminated": terminated,
		"createdAt":    "2026-06-02T11:00:00Z",
		"updatedAt":    "2026-06-02T12:00:00Z",
		"status":       status,
	})
	return string(b)
}

func jsonQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestSessionList_ProjectFilterAndDefaultFiltering(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "ls", "--project", "demo")
	if err != nil {
		t.Fatalf("session ls failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "demo:") || !strings.Contains(out, "demo-1") {
		t.Fatalf("output missing worker session:\n%s", out)
	}
	if strings.Contains(out, "demo-2") {
		t.Fatalf("orchestrator session should be hidden without --all:\n%s", out)
	}
	if !strings.Contains(out, "1 terminated session hidden") {
		t.Fatalf("hidden terminated hint missing:\n%s", out)
	}
	if !strings.Contains(out, "2 orchestrator sessions hidden (1 terminated). Use --all or `ao orchestrator ls` to show, and add --include-terminated for the terminated ones.") {
		t.Fatalf("hidden orchestrator hint missing:\n%s", out)
	}
	want := []string{
		"GET /api/v1/sessions?active=true&project=demo",
		"GET /api/v1/sessions?active=false&project=demo",
	}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

// --mine lists the sessions the calling session started, whatever its kind.
func TestSessionList_MineScopesToTheCallingSession(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	t.Setenv("AO_SESSION_ID", "demo-2")
	if _, errOut, err := executeCLI(t, deps, "session", "ls", "--mine"); err != nil {
		t.Fatalf("session ls --mine failed: %v\nstderr=%s", err, errOut)
	}
	if got := log.all(); len(got) == 0 || got[0] != "GET /api/v1/sessions?active=true&parentSessionId=demo-2" {
		t.Fatalf("requests = %#v, want the first scoped to the calling session", got)
	}

	if _, _, err := executeCLI(t, deps, "session", "ls", "--mine", "--project", "demo"); err == nil {
		t.Fatal("--mine with --project was accepted")
	}
	t.Setenv("AO_SESSION_ID", "")
	if _, _, err := executeCLI(t, deps, "session", "ls", "--mine"); err == nil {
		t.Fatal("--mine outside a session was accepted")
	}
}

func TestSessionList_HintsWhenOnlyTerminatedOrchestratorIsHidden(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodGet || r.URL.Path != "/api/v1/sessions" {
			http.NotFound(w, r)
			return
		}
		if r.URL.Query().Get("active") == "false" {
			_, _ = io.WriteString(w, `{"sessions":[`+sessionJSON("demo-orch-old", "demo", "orchestrator", "terminated", true)+`]}`)
			return
		}
		_, _ = io.WriteString(w, `{"sessions":[]}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "ls", "--project", "demo")
	if err != nil {
		t.Fatalf("session ls failed: %v\nstderr=%s", err, errOut)
	}
	// --all alone requests active sessions only, so the hint must name
	// --include-terminated too.
	if !strings.Contains(out, "1 terminated orchestrator session hidden. Use --all --include-terminated to show.") {
		t.Fatalf("terminated orchestrator hint missing:\n%s", out)
	}
	// Nothing is active, so "no active worker sessions" would wrongly suggest
	// an orchestrator is still running.
	if !strings.Contains(out, "(no active sessions)") {
		t.Fatalf("empty list with only a terminated orchestrator should say no active sessions:\n%s", out)
	}
	if strings.Contains(out, "terminated session hidden") {
		t.Fatalf("terminated orchestrator should not be reported as visible via --include-terminated alone:\n%s", out)
	}
}

func TestSessionList_SaysNoWorkerSessionsWhenALiveOrchestratorIsHidden(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodGet || r.URL.Path != "/api/v1/sessions" {
			http.NotFound(w, r)
			return
		}
		if r.URL.Query().Get("active") == "true" {
			_, _ = io.WriteString(w, `{"sessions":[`+sessionJSON("demo-orch", "demo", "orchestrator", "working", false)+`]}`)
			return
		}
		_, _ = io.WriteString(w, `{"sessions":[]}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "ls", "--project", "demo")
	if err != nil {
		t.Fatalf("session ls failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "(no active worker sessions)") || !strings.Contains(out, "1 orchestrator session hidden. Use --all") {
		t.Fatalf("a just-spawned orchestrator should read as hidden, not as a failed spawn:\n%s", out)
	}
}

func TestSessionList_JSONOutputDecodes(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "ls", "--project", "demo", "--json")
	if err != nil {
		t.Fatalf("session ls --json failed: %v\nstderr=%s", err, errOut)
	}
	var got sessionListOutput
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("session ls --json output is not decodable: %v\noutput=%s", err, out)
	}
	if got.Meta.HiddenTerminatedCount != 1 {
		t.Fatalf("hiddenTerminatedCount = %d, want 1", got.Meta.HiddenTerminatedCount)
	}
	if got.Meta.HiddenOrchestratorCount != 2 {
		t.Fatalf("hiddenOrchestratorCount = %d, want 2", got.Meta.HiddenOrchestratorCount)
	}
	// Agents often read only --json; the hidden footer must reach them too.
	if !strings.Contains(got.Meta.Hint, "2 orchestrator sessions hidden (1 terminated). Use --all or `ao orchestrator ls` to show, and add --include-terminated for the terminated ones.") ||
		!strings.Contains(got.Meta.Hint, "1 terminated session hidden.") {
		t.Fatalf("meta.hint = %q, want the hidden-session footer", got.Meta.Hint)
	}
	if len(got.Data) != 1 {
		t.Fatalf("len(data) = %d, want 1; data=%#v", len(got.Data), got.Data)
	}
	if got.Data[0].ID != "demo-1" || got.Data[0].ProjectID != "demo" || got.Data[0].Role != "worker" ||
		got.Data[0].URL != "https://orchestrator.inc/open/session/demo/demo-1?host=h_1" {
		t.Fatalf("unexpected JSON entry: %#v", got.Data[0])
	}
	// `session get --json` already carries the display name; `ls --json` must too so scripts can tell sessions apart.
	if got.Data[0].DisplayName != "Current Name" {
		t.Fatalf("displayName = %q, want %q", got.Data[0].DisplayName, "Current Name")
	}
	if got.Data[0].Model != "gpt-6.1-sol" || got.Data[0].Effort != "high" {
		t.Fatalf("list selection = %q/%q, want gpt-6.1-sol/high", got.Data[0].Model, got.Data[0].Effort)
	}
}

func TestSessionList_EnrichesPRColumnsAndKeepsFallbackFacts(t *testing.T) {
	cfg := setConfigEnv(t)
	var detailsMu sync.Mutex
	detailRequests := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/sessions":
			if r.URL.Query().Get("active") == "false" {
				_, _ = io.WriteString(w, `{"sessions":[]}`)
				return
			}
			_, _ = io.WriteString(w, `{"sessions":[
				{"id":"demo-1","projectId":"demo","kind":"worker","branch":"feat/INT-1327","activity":{"state":"working","lastActivityAt":"2026-06-02T12:00:00Z"},"isTerminated":false,"createdAt":"2026-06-02T11:00:00Z","updatedAt":"2026-06-02T12:00:00Z","status":"working","prs":[{"number":3,"ci":"passing","review":"approved"}]},
				{"id":"demo-2","projectId":"demo","kind":"worker","branch":"feat/INT-1328","activity":{"state":"idle","lastActivityAt":"2026-06-02T11:55:00Z"},"isTerminated":false,"createdAt":"2026-06-02T11:00:00Z","updatedAt":"2026-06-02T12:00:00Z","status":"idle","prs":[{"number":2,"ci":"failing","review":"changes_requested"}]}
			]}`)
		case "/api/v1/sessions/demo-1/pr":
			detailsMu.Lock()
			detailRequests["demo-1"]++
			detailsMu.Unlock()
			_, _ = io.WriteString(w, `{"sessionId":"demo-1","prs":[{"number":3,"ci":{"state":"passing"},"review":{"decision":"approved","unresolvedThreadCount":2}}]}`)
		case "/api/v1/sessions/demo-2/pr":
			detailsMu.Lock()
			detailRequests["demo-2"]++
			detailsMu.Unlock()
			w.WriteHeader(http.StatusBadGateway)
			_, _ = io.WriteString(w, `{"message":"SCM temporarily unavailable"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	now := time.Date(2026, 6, 2, 12, 5, 0, 0, time.UTC)
	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
		Now:          func() time.Time { return now },
	}, "session", "ls", "--project", "demo")
	if err != nil {
		t.Fatalf("session ls failed: %v\nstderr=%s", err, errOut)
	}
	for _, want := range []string{"SESSION", "ROLE", "BRANCH", "THREADS", "demo-1", "worker", "feat/INT-1327", "#3", "passing", "approved", "2", "working", "5m ago", "demo-2", "#2", "failing", "changes_requested"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output missing %q:\n%s", want, out)
		}
	}
	detailsMu.Lock()
	gotRequests := map[string]int{"demo-1": detailRequests["demo-1"], "demo-2": detailRequests["demo-2"]}
	detailsMu.Unlock()
	if !reflect.DeepEqual(gotRequests, map[string]int{"demo-1": 1, "demo-2": 1}) {
		t.Fatalf("PR summary requests = %#v, want one per session", gotRequests)
	}

	out, errOut, err = executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
		Now:          func() time.Time { return now },
	}, "session", "ls", "--project", "demo", "--json")
	if err != nil {
		t.Fatalf("session ls --json failed: %v\nstderr=%s", err, errOut)
	}
	var got sessionListOutput
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode enriched JSON: %v\noutput=%s", err, out)
	}
	if len(got.Data) != 2 || got.Data[0].Branch != "feat/INT-1327" || got.Data[0].Activity != "working" || got.Data[0].PRs[0].Threads == nil || *got.Data[0].PRs[0].Threads != 2 {
		t.Fatalf("first enriched entry = %#v, want branch, activity, and 2 threads", got.Data)
	}
	if got.Data[1].PRs[0].Threads != nil || got.Data[1].PRs[0].CI != "failing" || got.Data[1].PRs[0].Review != "changes_requested" {
		t.Fatalf("fallback entry = %#v, want basic facts and unknown thread count", got.Data[1])
	}
}

func TestSessionList_ReviewFollowsListFactsOverProviderSummary(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/sessions":
			if r.URL.Query().Get("active") == "false" {
				_, _ = io.WriteString(w, `{"sessions":[]}`)
				return
			}
			_, _ = io.WriteString(w, `{"sessions":[
				{"id":"demo-1","projectId":"demo","kind":"worker","activity":{"state":"idle","lastActivityAt":"2026-06-02T12:00:00Z"},"isTerminated":false,"createdAt":"2026-06-02T11:00:00Z","updatedAt":"2026-06-02T12:00:00Z","status":"idle","prs":[{"number":3,"ci":"passing","review":"approved"}]}
			]}`)
		case "/api/v1/sessions/demo-1/pr":
			_, _ = io.WriteString(w, `{"sessionId":"demo-1","prs":[{"number":3,"ci":{"state":"passing"},"review":{"decision":"none","unresolvedThreadCount":0}},{"number":4,"ci":{"state":"pending"},"review":{"decision":"review_required","unresolvedThreadCount":0}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", "--project", "demo", "--json")
	if err != nil {
		t.Fatalf("session ls --json failed: %v\nstderr=%s", err, errOut)
	}
	var got sessionListOutput
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode JSON: %v\noutput=%s", err, out)
	}
	if len(got.Data) != 1 || len(got.Data[0].PRs) != 2 {
		t.Fatalf("entries = %#v, want one session with two PRs", got.Data)
	}
	if got.Data[0].PRs[0].Review != "approved" {
		t.Fatalf("listed PR review = %q, want approved from the list facts", got.Data[0].PRs[0].Review)
	}
	if got.Data[0].PRs[1].Review != "review_required" {
		t.Fatalf("summary-only PR review = %q, want the summary's decision", got.Data[0].PRs[1].Review)
	}

	out, errOut, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "ls", "--project", "demo")
	if err != nil {
		t.Fatalf("session ls failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "approved") {
		t.Fatalf("table missing approved review:\n%s", out)
	}
}

func TestSessionList_ThreadCountUnknownVersusObservedZero(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/sessions":
			if r.URL.Query().Get("active") == "false" {
				_, _ = io.WriteString(w, `{"sessions":[]}`)
				return
			}
			_, _ = io.WriteString(w, `{"sessions":[
				{"id":"old-1","projectId":"demo","kind":"worker","activity":{"state":"idle","lastActivityAt":"2026-06-02T11:55:00Z"},"isTerminated":false,"createdAt":"2026-06-02T11:00:00Z","updatedAt":"2026-06-02T12:00:00Z","status":"idle","prs":[{"number":1,"ci":"passing","review":"approved"}]},
				{"id":"zero-1","projectId":"demo","kind":"worker","activity":{"state":"idle","lastActivityAt":"2026-06-02T11:55:00Z"},"isTerminated":false,"createdAt":"2026-06-02T11:00:00Z","updatedAt":"2026-06-02T12:00:00Z","status":"idle","prs":[{"number":2,"ci":"passing","review":"approved"}]}
			]}`)
		case "/api/v1/sessions/old-1/pr":
			// A pre-change daemon: the summary endpoint succeeds but does not
			// carry unresolvedThreadCount. That must read as unknown, not zero.
			_, _ = io.WriteString(w, `{"sessionId":"old-1","prs":[{"number":1,"ci":{"state":"passing"},"review":{"decision":"approved"}}]}`)
		case "/api/v1/sessions/zero-1/pr":
			_, _ = io.WriteString(w, `{"sessionId":"zero-1","prs":[{"number":2,"ci":{"state":"passing"},"review":{"decision":"approved","unresolvedThreadCount":0}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
		Now:          func() time.Time { return time.Date(2026, 6, 2, 12, 5, 0, 0, time.UTC) },
	}, "session", "ls", "--project", "demo", "--json")
	if err != nil {
		t.Fatalf("session ls --json failed: %v\nstderr=%s", err, errOut)
	}
	var got sessionListOutput
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("decode JSON: %v\noutput=%s", err, out)
	}
	if len(got.Data) != 2 {
		t.Fatalf("len(data) = %d, want 2; data=%#v", len(got.Data), got.Data)
	}
	if got.Data[0].PRs[0].Threads != nil {
		t.Fatalf("older-daemon entry threads = %#v, want unknown (nil)", got.Data[0].PRs[0].Threads)
	}
	if got.Data[1].PRs[0].Threads == nil || *got.Data[1].PRs[0].Threads != 0 {
		t.Fatalf("observed-zero entry threads = %#v, want explicit 0", got.Data[1].PRs[0].Threads)
	}

	out, errOut, err = executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
		Now:          func() time.Time { return time.Date(2026, 6, 2, 12, 5, 0, 0, time.UTC) },
	}, "session", "ls", "--project", "demo")
	if err != nil {
		t.Fatalf("session ls failed: %v\nstderr=%s", err, errOut)
	}
	for _, row := range []string{"old-1", "zero-1"} {
		if !strings.Contains(out, row) {
			t.Fatalf("output missing %q:\n%s", row, out)
		}
	}
	if !strings.Contains(out, "-") {
		t.Fatalf("table output missing unknown-count dash:\n%s", out)
	}
}

func TestSessionList_AllIncludesOrchestratorsWithoutHiddenHint(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "ls", "--project", "demo", "--all")
	if err != nil {
		t.Fatalf("session ls --all failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "demo-1") || !strings.Contains(out, "demo-2") {
		t.Fatalf("output missing worker or orchestrator session:\n%s", out)
	}
	fields := strings.Join(strings.Fields(out), " ")
	if !strings.Contains(fields, "demo-1 worker") || !strings.Contains(fields, "demo-2 orchestrator") {
		t.Fatalf("output does not distinguish worker and orchestrator roles:\n%s", out)
	}
	if strings.Contains(out, "orchestrator session hidden") {
		t.Fatalf("output reports hidden orchestrators with --all:\n%s", out)
	}
}

func TestSessionGet_SuccessWithProjectScope(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "get", "demo-1", "-p", "demo")
	if err != nil {
		t.Fatalf("session get failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "id: demo-1") || !strings.Contains(out, "project: demo") ||
		!strings.Contains(out, "model: gpt-6.1-sol") || !strings.Contains(out, "effort: high") {
		t.Fatalf("unexpected get output:\n%s", out)
	}
	want := []string{"GET /api/v1/sessions/demo-1", "GET /api/v1/reports?projectId=demo&sessionId=demo-1"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionGet_ShowsTheLatestReport(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v1/reports" {
			_, _ = io.WriteString(w, `{"reports":[{"state":"waiting","note":"CI running","createdAt":"2026-12-20T09:00:00Z"},`+
				`{"state":"done","note":"theme picker works","createdAt":"2026-12-20T10:00:00Z","outputs":[{"kind":"pr_created","reference":"https://example.test/pr/1"}]}]}`)
			return
		}
		_, _ = io.WriteString(w, `{"session":{"id":"demo-1","projectId":"demo","kind":"worker","status":"idle","prs":[]}}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "session", "get", "demo-1")
	if err != nil || !strings.Contains(out, "latest report: done at 2026-12-20T10:00:00Z: theme picker works\n  pr_created: https://example.test/pr/1\n") || strings.Contains(out, "CI running") {
		t.Fatalf("latest report: err=%v stderr=%s\n%s", err, errOut, out)
	}
	out, _, err = executeCLI(t, deps, "session", "get", "demo-1", "--json")
	var got sessionDetailsResponse
	if err != nil || json.Unmarshal([]byte(out), &got) != nil || got.LatestReport == nil || got.LatestReport.State != "done" {
		t.Fatalf("latest report JSON: err=%v\n%s", err, out)
	}
}

func TestSessionGet_JSONOutputDecodes(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "get", "demo-1", "--project", "demo", "--json")
	if err != nil {
		t.Fatalf("session get --json failed: %v\nstderr=%s", err, errOut)
	}
	var got sessionResponse
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("session get --json output is not decodable: %v\noutput=%s", err, out)
	}
	if got.Session.ID != "demo-1" || got.Session.ProjectID != "demo" || got.Session.Status != "working" ||
		got.Session.Model != "gpt-6.1-sol" || got.Session.Effort != "high" {
		t.Fatalf("unexpected session JSON: %#v", got.Session)
	}
}

func TestSessionGet_MemcodePendingModelIsExplicit(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"session":{"id":"demo-1","projectId":"demo","kind":"worker","harness":"memcode","modelPending":true,"status":"idle","prs":[]}}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "session", "get", "demo-1")
	if err != nil || !strings.Contains(out, "model: pending") {
		t.Fatalf("pending model text: err=%v stderr=%s output=%s", err, errOut, out)
	}
	out, errOut, err = executeCLI(t, deps, "session", "get", "demo-1", "--json")
	if err != nil {
		t.Fatalf("pending model JSON: %v stderr=%s", err, errOut)
	}
	var got sessionResponse
	if err := json.Unmarshal([]byte(out), &got); err != nil || !got.Session.ModelPending || got.Session.Model != "" {
		t.Fatalf("pending model JSON: err=%v output=%s", err, out)
	}
}

func TestSessionGet_PrintsArtifactsWithPublicLinks(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/sessions/demo-1" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"session":{"id":"demo-1","projectId":"demo","kind":"worker","status":"working","prs":[],"artifactFiles":[`+
			`{"path":"explainer.html","kind":"html","shareUrl":"https://share.test/abc"},{"path":"notes.md","kind":"markdown"}]}}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "session", "get", "demo-1")
	if err != nil {
		t.Fatalf("session get failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "artifacts:\n  explainer.html (share link: https://share.test/abc)\n  notes.md\n") {
		t.Fatalf("artifacts not listed with their links:\n%s", out)
	}
	if strings.Contains(out, "model:") || strings.Contains(out, "effort:") {
		t.Fatalf("older daemon response must omit unknown selection:\n%s", out)
	}

	out, errOut, err = executeCLI(t, deps, "session", "get", "demo-1", "--json")
	if err != nil {
		t.Fatalf("session get --json failed: %v\nstderr=%s", err, errOut)
	}
	var got sessionResponse
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatal(err)
	}
	if want := []sessionArtifactDTO{{Path: "explainer.html", Kind: "html", ShareURL: "https://share.test/abc"}, {Path: "notes.md", Kind: "markdown"}}; !reflect.DeepEqual(got.Session.ArtifactFiles, want) {
		t.Fatalf("artifactFiles = %#v, want %#v", got.Session.ArtifactFiles, want)
	}
	if got.Session.Model != "" || got.Session.Effort != "" {
		t.Fatalf("older daemon selection = %q/%q, want empty", got.Session.Model, got.Session.Effort)
	}
}

func TestSessionKill_SuccessWithProjectScope(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "kill", "demo-1", "--project", "demo")
	if err != nil {
		t.Fatalf("session kill failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "session demo-1 killed") {
		t.Fatalf("unexpected kill output:\n%s", out)
	}
	want := []string{"GET /api/v1/sessions/demo-1", "POST /api/v1/sessions/demo-1/kill"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionInterrupt_SuccessWithProjectScope(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "interrupt", "demo-1", "--project", "demo")
	if err != nil {
		t.Fatalf("session interrupt failed: %v\nstderr=%s", err, errOut)
	}
	if out != "interrupt requested for session demo-1\n" {
		t.Fatalf("unexpected interrupt output: %q", out)
	}
	want := []string{"GET /api/v1/sessions/demo-1", "POST /api/v1/sessions/demo-1/stop-turn"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

// TestSessionKill_PreservedWorkspaceNote: freed=false means the daemon
// terminated the session but kept the worktree (uncommitted changes are never
// force-deleted) — the CLI must say so instead of implying a full teardown.
func TestSessionKill_PreservedWorkspaceNote(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/kill" {
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","freed":false}`)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "kill", "demo-1")
	if err != nil {
		t.Fatalf("session kill failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "session demo-1 killed (workspace preserved)") {
		t.Fatalf("unexpected kill output:\n%s", out)
	}
}
func TestSessionKill_PendingCleanupNote(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/kill" {
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","freed":false,"cleanupPending":true}`)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "kill", "demo-1")
	if err != nil {
		t.Fatalf("session kill failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "session demo-1 killed (workspace cleanup pending)") {
		t.Fatalf("unexpected kill output:\n%s", out)
	}
}

func TestSessionRestore_SuccessWithProjectScope(t *testing.T) {
	cfg := setConfigEnv(t)
	log := &sessionRequestLog{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		log.append(r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "terminated", true)+`}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/restore":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","session":`+sessionJSON("demo-1", "demo", "worker", "idle", false)+`}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "restore", "demo-1", "-p", "demo")
	if err != nil {
		t.Fatalf("session restore failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "session demo-1 restored") || !strings.Contains(out, "project: demo") {
		t.Fatalf("unexpected restore output:\n%s", out)
	}
	want := []string{"GET /api/v1/sessions/demo-1", "POST /api/v1/sessions/demo-1/restore"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionRestore_ExitedOrchestratorResumesAgentInPlace(t *testing.T) {
	cfg := setConfigEnv(t)
	log := &sessionRequestLog{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		log.append(r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-orch":
			_, _ = io.WriteString(w, `{"session":{"id":"demo-orch","projectId":"demo","kind":"orchestrator","harness":"codex","activity":{"state":"exited","lastActivityAt":"2026-06-02T12:00:00Z"},"isTerminated":false,"status":"exited"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-orch/resume-agent":
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-orch","resumeMode":"native","session":{"id":"demo-orch","projectId":"demo","kind":"orchestrator","activity":{"state":"idle"},"isTerminated":false,"status":"idle"}}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "restore", "demo-orch", "--project", "demo")
	if err != nil {
		t.Fatalf("session restore failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "agent resumed for session demo-orch") || !strings.Contains(out, "mode: native") {
		t.Fatalf("unexpected restore output:\n%s", out)
	}
	want := []string{
		"GET /api/v1/sessions/demo-orch",
		"POST /api/v1/sessions/demo-orch/resume-agent",
	}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

// `session ls` reports a session that never started as "start failed" in the
// table, and carries the provision state in --json, where activity stays idle.
func TestSessionList_ShowsFailedStart(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/v1/sessions" && r.URL.Query().Get("active") == "true":
			_, _ = io.WriteString(w, `{"sessions":[{"id":"demo-1","projectId":"demo","kind":"worker","activity":{"state":"idle"},"isTerminated":false,"status":"idle","provisionState":"failed","provisionError":"default branch is unresolved","prs":[]}]}`)
		case r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"sessions":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "session", "ls")
	if err != nil || !strings.Contains(out, "start failed") || strings.Contains(out, "idle") {
		t.Fatalf("session ls: err=%v stderr=%s out:\n%s", err, errOut, out)
	}
	out, errOut, err = executeCLI(t, deps, "session", "ls", "--json")
	if err != nil || !strings.Contains(out, `"provisionState": "failed"`) || !strings.Contains(out, `"provisionError": "default branch is unresolved"`) {
		t.Fatalf("session ls --json: err=%v stderr=%s out:\n%s", err, errOut, out)
	}
}

// A worker whose agent rejected its prompt reads idle; `session ls` says
// "turn failed" and `session get` / --json carry the provider's error.
func TestSessionListAndGet_ShowFailedLatestTurn(t *testing.T) {
	cfg := setConfigEnv(t)
	const sess = `{"id":"demo-1","projectId":"demo","kind":"worker","activity":{"state":"idle"},"isTerminated":false,"status":"idle","lastTurnError":"model_not_found: 'model-x' is not supported","prs":[]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/v1/sessions" && r.URL.Query().Get("active") == "true":
			_, _ = io.WriteString(w, `{"sessions":[`+sess+`]}`)
		case r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"sessions":[]}`)
		case r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sess+`}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "session", "ls")
	if err != nil || !strings.Contains(out, "turn failed") {
		t.Fatalf("session ls: err=%v stderr=%s out:\n%s", err, errOut, out)
	}
	out, _, err = executeCLI(t, deps, "session", "ls", "--json")
	if err != nil || !strings.Contains(out, `"lastTurnError": "model_not_found: 'model-x' is not supported"`) {
		t.Fatalf("session ls --json: err=%v out:\n%s", err, out)
	}
	out, _, err = executeCLI(t, deps, "session", "get", "demo-1")
	if err != nil || !strings.Contains(out, "last turn failed: model_not_found: 'model-x' is not supported") {
		t.Fatalf("session get: err=%v out:\n%s", err, out)
	}
}

// A session that never started shows why in `session get`.
// `session restore` retries it through resume-agent and waits for the retried
// start, so a second failure is reported instead of "agent resumed".
func TestSessionRestore_FailedStartRetries(t *testing.T) {
	spawnStartPollInterval = time.Millisecond
	t.Cleanup(func() { spawnStartPollInterval = 500 * time.Millisecond })
	failed := `{"session":{"id":"demo-1","projectId":"demo","kind":"worker","activity":{"state":"idle"},"isTerminated":false,"status":"idle","provisionState":"failed","provisionError":"default branch is unresolved"}}`
	for _, tc := range []struct {
		name, settled, wantOut, wantErr string
	}{
		{name: "retry starts", settled: `{"session":{"id":"demo-1","projectId":"demo","status":"working","provisionState":"ready"}}`, wantOut: "agent resumed for session demo-1"},
		{name: "retry fails again", settled: failed, wantErr: "session demo-1 failed to start: default branch is unresolved"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			log := &sessionRequestLog{}
			resumed := false
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				log.append(r)
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1" && resumed:
					_, _ = io.WriteString(w, tc.settled)
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
					_, _ = io.WriteString(w, failed)
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/resume-agent":
					resumed = true
					_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","resumeMode":"saved_prompt","session":{"id":"demo-1","projectId":"demo","kind":"worker","activity":{"state":"idle"},"isTerminated":false,"status":"spawning","provisionState":"provisioning"}}`)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			deps := Deps{ProcessAlive: func(int) bool { return true }}

			out, errOut, err := executeCLI(t, deps, "session", "get", "demo-1")
			if err != nil || !strings.Contains(out, "start failed: default branch is unresolved") {
				t.Fatalf("session get: err=%v stderr=%s out:\n%s", err, errOut, out)
			}
			out, _, err = executeCLI(t, deps, "session", "restore", "demo-1")
			want := []string{
				"GET /api/v1/sessions/demo-1",
				"GET /api/v1/reports?projectId=demo&sessionId=demo-1",
				"GET /api/v1/sessions/demo-1",
				"POST /api/v1/sessions/demo-1/resume-agent",
				"GET /api/v1/sessions/demo-1",
			}
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) || strings.Contains(out, "agent resumed") {
					t.Fatalf("session restore: err=%v out=%q, want %q and no success line", err, out, tc.wantErr)
				}
			} else {
				if err != nil || !strings.Contains(out, tc.wantOut) {
					t.Fatalf("session restore: err=%v out=%q, want %q", err, out, tc.wantOut)
				}
				// The reported session is re-read after the start, so it does
				// not mix the retry request's status with the settled state.
				want = append(want, "GET /api/v1/sessions/demo-1")
			}
			if got := log.all(); !reflect.DeepEqual(got, want) {
				t.Fatalf("requests = %#v, want %#v", got, want)
			}
			if tc.wantErr == "" {
				out, _, err = executeCLI(t, deps, "session", "resume-agent", "demo-1", "--json")
				if err != nil || !strings.Contains(out, `"status": "working"`) || strings.Contains(out, "spawning") || !strings.Contains(out, `"provisionState": "ready"`) {
					t.Fatalf("resume-agent --json: err=%v out=%s, want the settled session", err, out)
				}
			}
		})
	}
}

func TestSessionExitAndResumeAgentUseProcessOnlyRoutes(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "session", "exit-agent", "demo-1", "--project", "demo")
	if err != nil {
		t.Fatalf("session exit-agent failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "agent exited for session demo-1") {
		t.Fatalf("unexpected exit-agent output:\n%s", out)
	}

	out, errOut, err = executeCLI(t, deps, "session", "resume-agent", "demo-1")
	if err != nil {
		t.Fatalf("session resume-agent failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "agent resumed for session demo-1") || !strings.Contains(out, "mode: native") {
		t.Fatalf("unexpected resume-agent output:\n%s", out)
	}

	want := []string{
		"GET /api/v1/sessions/demo-1",
		"POST /api/v1/sessions/demo-1/exit-agent",
		"POST /api/v1/sessions/demo-1/resume-agent",
	}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionCleanup_YesSkipsPrompt(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		In:           strings.NewReader("no\n"),
		ProcessAlive: func(int) bool { return true },
	}, "session", "cleanup", "--project", "demo", "--yes")
	if err != nil {
		t.Fatalf("session cleanup failed: %v\nstderr=%s", err, errOut)
	}
	if strings.Contains(out, "Type yes to confirm") {
		t.Fatalf("--yes should skip confirmation prompt:\n%s", out)
	}
	for _, want := range []string{"Checking for completed sessions", "Would clean demo-old", "Would clean demo-orch", "Cleaned: demo-old", "Cleaned: demo-orch", "Cleanup complete. 2 sessions cleaned."} {
		if !strings.Contains(out, want) {
			t.Fatalf("cleanup output missing %q:\n%s", want, out)
		}
	}
	want := []string{
		"GET /api/v1/sessions?active=false&project=demo",
		"POST /api/v1/sessions/cleanup?project=demo",
	}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

// TestSessionCleanup_ReportsAlreadyGoneWorkspacesSeparately: a workspace whose
// directory was already missing tears down without error but reclaims nothing.
// Folding it into the cleaned count is what lets a batch run report hundreds of
// sessions cleaned while disk usage does not move, so the summary has to keep
// the two apart.
func TestSessionCleanup_ReportsAlreadyGoneWorkspacesSeparately(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"sessions":[`+
				sessionJSON("demo-old", "demo", "worker", "terminated", true)+`,`+
				sessionJSON("demo-orch", "demo", "orchestrator", "terminated", true)+`]}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/cleanup":
			_, _ = io.WriteString(w, `{"ok":true,"cleaned":["demo-old"],"alreadyGone":["demo-orch"],"skipped":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "cleanup", "--project", "demo", "--yes")
	if err != nil {
		t.Fatalf("session cleanup failed: %v\nstderr=%s", err, errOut)
	}
	for _, want := range []string{
		"Cleaned: demo-old",
		"Already gone: demo-orch (workspace was missing; nothing reclaimed)",
		"Cleanup complete. 1 session cleaned, 1 already gone.",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("cleanup output missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "Cleaned: demo-orch") {
		t.Fatalf("a workspace that was already gone must not be reported as cleaned:\n%s", out)
	}
}

// TestSessionCleanup_DryRunListsWithoutPromptingOrDeleting: --dry-run must
// preview the candidate sessions and stop there — no confirmation prompt and,
// critically, no POST to the cleanup endpoint, so nothing is removed.
func TestSessionCleanup_DryRunListsWithoutPromptingOrDeleting(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		// A prompt would block on empty input and fail; --dry-run must not read it.
		In:           strings.NewReader(""),
		ProcessAlive: func(int) bool { return true },
	}, "session", "cleanup", "--project", "demo", "--dry-run")
	if err != nil {
		t.Fatalf("session cleanup --dry-run failed: %v\nstderr=%s", err, errOut)
	}
	if strings.Contains(out, "Type yes to confirm") {
		t.Fatalf("--dry-run must not prompt for confirmation:\n%s", out)
	}
	for _, want := range []string{"Would clean demo-old", "Would clean demo-orch", "(dry-run: no sessions were removed)"} {
		if !strings.Contains(out, want) {
			t.Fatalf("dry-run output missing %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "Cleaned:") || strings.Contains(out, "sessions cleaned") {
		t.Fatalf("--dry-run must not report removals:\n%s", out)
	}
	// Only the candidate listing GET is allowed; no cleanup POST may be sent.
	want := []string{"GET /api/v1/sessions?active=false&project=demo"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

// TestSessionCleanup_ReportsSkippedWorkspaces: a session whose workspace was
// preserved must be listed with its reason and counted in the summary —
// previously the CLI printed "Would clean N" then "0 sessions cleaned" with no
// explanation, leaking workspaces invisibly.
func TestSessionCleanup_ReportsSkippedWorkspaces(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions":
			_, _ = io.WriteString(w, `{"sessions":[`+
				sessionJSON("demo-old", "demo", "worker", "terminated", true)+`,`+
				sessionJSON("demo-orch", "demo", "orchestrator", "terminated", true)+`]}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/cleanup":
			_, _ = io.WriteString(w, `{"ok":true,"cleaned":["demo-old"],"skipped":[{"sessionId":"demo-orch","code":"dirty","reason":"workspace has uncommitted changes"}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "cleanup", "--project", "demo", "--yes")
	if err != nil {
		t.Fatalf("session cleanup failed: %v\nstderr=%s", err, errOut)
	}
	for _, want := range []string{
		"Cleaned: demo-old",
		"Skipped: demo-orch (workspace has uncommitted changes) [dirty]\n",
		"Cleanup complete. 1 session cleaned, 1 skipped.",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("cleanup output missing %q:\n%s", want, out)
		}
	}
}

func TestSessionCleanup_PromptFailsWithoutInput(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{
		In:           strings.NewReader(""),
		ProcessAlive: func(int) bool { return true },
	}, "session", "cleanup", "--project", "demo")
	if err == nil {
		t.Fatal("expected cleanup prompt without input to fail")
	}
	if got := ExitCode(err); got != 1 {
		t.Fatalf("exit code = %d, want 1", got)
	}
	if !strings.Contains(out, "Type yes to confirm") {
		t.Fatalf("output missing confirmation prompt:\n%s", out)
	}
	want := []string{"GET /api/v1/sessions?active=false&project=demo"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionRename_SuccessWithProjectScope(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "rename", "demo-1", "New Name", "-p", "demo")
	if err != nil {
		t.Fatalf("session rename failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, `session demo-1 renamed to "New Name"`) {
		t.Fatalf("unexpected rename output:\n%s", out)
	}
	want := []string{"GET /api/v1/sessions/demo-1", "PATCH /api/v1/sessions/demo-1"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionRename_OrchestratorRefusalIsRuntimeError(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, _, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "rename", "demo-2", "New Name")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), "ORCHESTRATOR_RENAME_UNSUPPORTED") {
		t.Fatalf("err=%v exit=%d, want orchestrator rename refusal runtime error", err, ExitCode(err))
	}
	if strings.Contains(out, "renamed") {
		t.Fatalf("refused rename reported success:\n%s", out)
	}
}

func TestSessionCommands_MissingIDIsUsageError(t *testing.T) {
	setConfigEnv(t)
	for _, sub := range []string{"get", "kill", "interrupt", "restore", "exit-agent", "resume-agent"} {
		t.Run(sub, func(t *testing.T) {
			_, _, err := executeCLI(t, Deps{}, "session", sub)
			if err == nil {
				t.Fatal("expected missing id to fail")
			}
			if got := ExitCode(err); got != 2 {
				t.Fatalf("exit code = %d, want 2 (err=%v)", got, err)
			}
		})
	}
}

func TestSessionRename_MissingNameIsUsageError(t *testing.T) {
	setConfigEnv(t)

	_, _, err := executeCLI(t, Deps{}, "session", "rename", "demo-1")
	if err == nil {
		t.Fatal("expected missing name to fail")
	}
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2 (err=%v)", got, err)
	}
}

func TestSessionGet_ProjectMismatchDoesNotPassScope(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "get", "demo-1", "--project", "other")
	if err == nil {
		t.Fatal("expected project mismatch to fail")
	}
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2", got)
	}
	if !strings.Contains(err.Error(), "not in project other") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestSessionRename_ProjectMismatchDoesNotPatch(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "rename", "demo-1", "New Name", "--project", "other")
	if err == nil {
		t.Fatal("expected project mismatch to fail")
	}
	if got := ExitCode(err); got != 2 {
		t.Fatalf("exit code = %d, want 2", got)
	}
	if !strings.Contains(err.Error(), "not in project other") {
		t.Fatalf("unexpected error: %v", err)
	}
	want := []string{"GET /api/v1/sessions/demo-1"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests = %#v, want %#v", got, want)
	}
}

func TestSessionClaimPR_ProjectScopeMismatchIsUsage(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "https://github.com/aoagents/agent-orchestrator/pull/142", "-p", "other")
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "session demo-1 is not in project other") {
		t.Fatalf("err=%v exit=%d, want project mismatch usage", err, ExitCode(err))
	}
	want := []string{"GET /api/v1/sessions/demo-1"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests=%#v want %#v", got, want)
	}
}

func TestSessionClaimPR_UsesCurrentSessionFromEnv(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "demo-1")
	cfg := setConfigEnv(t)
	srv, log := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "142")
	if err != nil {
		t.Fatalf("claim-pr with AO_SESSION_ID failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(out, "claimed PR #142") {
		t.Fatalf("unexpected output: %s", out)
	}
	// A plain claim is not a review, so it says nothing about reviewing.
	if strings.Contains(out, "review") {
		t.Fatalf("plain claim output mentions reviewing: %s", out)
	}
	want := []string{
		"GET /api/v1/sessions/demo-1",
		"GET /api/v1/projects/demo",
		"POST /api/v1/sessions/demo-1/pr/claim",
	}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests=%#v want %#v", got, want)
	}
}

func TestSessionClaimPR_OneArgRequiresCurrentSessionEnv(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	setConfigEnv(t)

	_, _, err := executeCLI(t, Deps{}, "session", "claim-pr", "142")
	if err == nil || ExitCode(err) != 2 {
		t.Fatalf("err=%v exit=%d, want usage error", err, ExitCode(err))
	}
	if !strings.Contains(err.Error(), "pass <session-id> or set AO_SESSION_ID") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestSessionClaimPR_HelpDocumentsCurrentSessionShorthand(t *testing.T) {
	out, _, err := executeCLI(t, Deps{}, "session", "claim-pr", "--help")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"claim-pr [<session-id>] <pr-ref>",
		"current session is read from AO_SESSION_ID",
		"ao session claim-pr 88",
		"ao session claim-pr mer-3 88",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("help missing %q:\n%s", want, out)
		}
	}
}

func TestSessionClaimPR_JSONAndNoTakeoverError(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, _ := sessionCommandServer(t)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "https://github.com/aoagents/agent-orchestrator/pull/142", "--json")
	if err != nil {
		t.Fatalf("claim-pr --json failed: %v stderr=%s", err, errOut)
	}
	var got claimPRResponse
	if err := json.Unmarshal([]byte(out), &got); err != nil || got.SessionID != "demo-1" || len(got.PRs) != 1 || got.PRs[0].Number != 142 {
		t.Fatalf("bad json err=%v got=%#v out=%s", err, got, out)
	}

	_, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "https://github.com/aoagents/agent-orchestrator/pull/142", "--no-takeover")
	if err == nil || ExitCode(err) != 1 || !strings.Contains(err.Error(), "PR_CLAIMED_BY_ACTIVE_SESSION") {
		t.Fatalf("err=%v exit=%d, want takeover refusal runtime error", err, ExitCode(err))
	}
}

// TestSessionClaimPR_Draft covers #4171 from the CLI side: claiming a draft PR
// succeeds and the draft state survives into `--json` output instead of the
// daemon answering PR_NOT_OPEN.
func TestSessionClaimPR_Draft(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "working", false)+`}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/pr/claim":
			var req claimPRRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","prs":[{"url":`+jsonQuote(req.PR)+`,"number":4168,"state":"draft","ci":"pending","review":"none","mergeability":"unknown","reviewComments":false,"updatedAt":"2026-08-20T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "4168")
	if err != nil {
		t.Fatalf("claim-pr draft failed: %v stderr=%s", err, errOut)
	}
	if !strings.Contains(out, "claimed PR #4168") {
		t.Fatalf("unexpected output: %s", out)
	}

	out, errOut, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "4168", "--json")
	if err != nil {
		t.Fatalf("claim-pr draft --json failed: %v stderr=%s", err, errOut)
	}
	var got claimPRResponse
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatalf("bad json err=%v out=%s", err, out)
	}
	if len(got.PRs) != 1 || got.PRs[0].State != "draft" {
		t.Fatalf("claim response = %#v, want a single draft PR", got.PRs)
	}
}

func TestSessionClaimPR_GitLabMR(t *testing.T) {
	cfg := setConfigEnv(t)
	var capturedReq claimPRRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "working", false)+`}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://gitlab.com/castai/ctxd","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/pr/claim":
			_ = json.NewDecoder(r.Body).Decode(&capturedReq)
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","prs":[{"url":"`+capturedReq.PR+`","number":9,"state":"open","ci":"passing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "https://gitlab.com/castai/ctxd/-/merge_requests/9")
	if err != nil {
		t.Fatalf("claim-pr gitlab failed: %v", err)
	}
	if capturedReq.PR != "https://gitlab.com/castai/ctxd/-/merge_requests/9" {
		t.Fatalf("claim request PR = %q, want gitlab MR URL", capturedReq.PR)
	}
}

func TestSessionClaimPR_GitLabNumericRef(t *testing.T) {
	cfg := setConfigEnv(t)
	var capturedReq claimPRRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "working", false)+`}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://gitlab.com/castai/ctxd","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/pr/claim":
			_ = json.NewDecoder(r.Body).Decode(&capturedReq)
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","prs":[{"url":"`+capturedReq.PR+`","number":9,"state":"open","ci":"passing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "9")
	if err != nil {
		t.Fatalf("claim-pr gitlab numeric failed: %v", err)
	}
	if capturedReq.PR != "https://gitlab.com/castai/ctxd/-/merge_requests/9" {
		t.Fatalf("claim request PR = %q, want expanded gitlab MR URL", capturedReq.PR)
	}
}

func TestSessionClaimPR_GHFallbackWhenProjectRepoMissing(t *testing.T) {
	cfg := setConfigEnv(t)
	log := &sessionRequestLog{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		log.append(r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "working", false)+`}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"","defaultBranch":"main"}}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/pr/claim":
			var req claimPRRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","prs":[{"url":`+jsonQuote(req.PR)+`,"number":142,"state":"open","ci":"passing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	var ghDir string
	out, _, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
		CommandOutputInDir: func(_ context.Context, dir, name string, args ...string) ([]byte, error) {
			ghDir = dir
			if name != "gh" {
				t.Fatalf("command name=%s", name)
			}
			return []byte("https://github.com/aoagents/agent-orchestrator\n"), nil
		},
	}, "session", "claim-pr", "demo-1", "142")
	if err != nil {
		t.Fatalf("claim-pr fallback failed: %v", err)
	}
	if ghDir != "/repo/demo" || !strings.Contains(out, "claimed PR #142") {
		t.Fatalf("ghDir=%q out=%s", ghDir, out)
	}
}

// A spawn and a restore run the project's Setup, which the daemon bounds by
// the Setup steps' own limits; a client timeout would cut a long Setup short.
func TestSetupCallsHaveNoClientTimeout(t *testing.T) {
	for _, tc := range []struct {
		name string
		call string
		args []string
	}{
		{"spawn", "POST /api/v1/sessions", []string{"spawn", "--project", "demo", "--agent", "codex", "--name", "worker"}},
		{"restore", "POST /api/v1/sessions/demo-1/restore", []string{"session", "restore", "demo-1", "-p", "demo"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
					_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","defaultBranch":"main"}}`)
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
					_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
					_, _ = io.WriteString(w, `{"session":{"id":"demo-9","status":"idle"}}`)
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
					_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "terminated", true)+`}`)
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/restore":
					_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","session":`+sessionJSON("demo-1", "demo", "worker", "idle", false)+`}`)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			var seen bool
			var deadline time.Time
			var hasDeadline bool
			client := &http.Client{Timeout: 2 * time.Second, Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.Method+" "+req.URL.Path == tc.call {
					seen = true
					deadline, hasDeadline = req.Context().Deadline()
				}
				return http.DefaultTransport.RoundTrip(req)
			})}
			_, errOut, err := executeCLI(t, Deps{HTTPClient: client, ProcessAlive: func(int) bool { return true }}, tc.args...)
			if err != nil {
				t.Fatalf("%s failed: %v\nstderr=%s", tc.name, err, errOut)
			}
			if !seen {
				t.Fatalf("%s never called %s", tc.name, tc.call)
			}
			if hasDeadline {
				t.Fatalf("%s request deadline in %s, want no client timeout", tc.call, time.Until(deadline).Round(time.Minute))
			}
		})
	}
}

// The session that spawned the killed one shows the termination only when it
// ran the kill, so the CLI names the AO session it runs in.
func TestSessionKill_SendsCallerSession(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "orchestrator-1")
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/kill" {
			_ = json.NewDecoder(r.Body).Decode(&body)
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","freed":true}`)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "kill", "demo-1"); err != nil {
		t.Fatalf("session kill failed: %v\nstderr=%s", err, errOut)
	}
	if body["callerSessionId"] != "orchestrator-1" {
		t.Fatalf("kill body = %v, want callerSessionId orchestrator-1", body)
	}
}

// reviewClaimServer is a fake daemon for review claims. It records each API
// request with its body, reports the session's switches as all on, and
// refuses the claim when refuseClaim is set.
func reviewClaimServer(t *testing.T, refuseClaim bool) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if strings.HasPrefix(r.URL.Path, "/api/v1/") {
			mu.Lock()
			got = append(got, strings.TrimSpace(r.Method+" "+r.URL.Path+" "+string(body)))
			mu.Unlock()
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1":
			sess := strings.TrimSuffix(sessionJSON("demo-1", "demo", "worker", "working", false), "}") +
				`,"autoInjectCI":true,"autoInjectReview":true,"autoReviewEnabled":true}`
			_, _ = io.WriteString(w, `{"session":`+sess+`}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
			_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/aoagents/agent-orchestrator","defaultBranch":"main"}}`)
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/demo-1/auto-inject-"):
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1"}`)
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/sessions/demo-1/auto-review":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("demo-1", "demo", "worker", "working", false)+`}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/demo-1/pr/claim":
			if refuseClaim {
				w.WriteHeader(http.StatusConflict)
				_, _ = io.WriteString(w, `{"error":"conflict","code":"PR_CLAIMED_BY_ACTIVE_SESSION","message":"PR is already claimed by active session demo-2 (omit --no-takeover to steal)"}`)
				return
			}
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-1","prs":[{"url":"https://github.com/aoagents/agent-orchestrator/pull/142","number":142,"state":"open","ci":"failing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":false,"takenOverFrom":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), got...)
	}
}

func TestSessionClaimPRReview_TurnsEverySwitchOffBeforeTheClaim(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "demo-1")
	cfg := setConfigEnv(t)
	srv, requests := reviewClaimServer(t, false)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "142", "--no-takeover", "--review")
	if err != nil {
		t.Fatalf("claim-pr --review failed: %v stderr=%s", err, errOut)
	}
	want := []string{
		"GET /api/v1/sessions/demo-1",
		"GET /api/v1/projects/demo",
		"GET /api/v1/sessions/demo-1",
		`PATCH /api/v1/sessions/demo-1/auto-inject-ci {"autoInjectCI":false}`,
		`PATCH /api/v1/sessions/demo-1/auto-inject-review {"autoInjectReview":false}`,
		`PUT /api/v1/sessions/demo-1/auto-review {"enabled":false}`,
		`POST /api/v1/sessions/demo-1/pr/claim {"pr":"https://github.com/aoagents/agent-orchestrator/pull/142","allowTakeover":false}`,
	}
	if got := requests(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests=%#v want %#v", got, want)
	}
	if !strings.Contains(out, "claimed PR #142") || !strings.Contains(out, "reviewing: automatic fixing of CI failures, merge conflicts and review comments and native auto-review are off") {
		t.Fatalf("unexpected output: %s", out)
	}
}

// --review alone must never take the PR from another active session: that
// session would lose the PR's feedback, because the PR follows the reviewer's
// switches once claimed.
func TestSessionClaimPRReview_ImpliesNoTakeover(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := reviewClaimServer(t, false)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "142", "--review"); err != nil {
		t.Fatalf("claim-pr --review failed: %v stderr=%s", err, errOut)
	}
	got := requests()
	claim := `POST /api/v1/sessions/demo-1/pr/claim {"pr":"https://github.com/aoagents/agent-orchestrator/pull/142","allowTakeover":false}`
	if len(got) == 0 || got[len(got)-1] != claim {
		t.Fatalf("requests=%#v, want the claim last with allowTakeover false", got)
	}
}

func TestSessionClaimPRReviewFalse_TurnsFixingBackOnToTakeOver(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := reviewClaimServer(t, false)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "142", "--review=false")
	if err != nil {
		t.Fatalf("claim-pr --review=false failed: %v stderr=%s", err, errOut)
	}
	want := []string{
		"GET /api/v1/sessions/demo-1",
		"GET /api/v1/projects/demo",
		"GET /api/v1/sessions/demo-1",
		`PATCH /api/v1/sessions/demo-1/auto-inject-ci {"autoInjectCI":true}`,
		`PATCH /api/v1/sessions/demo-1/auto-inject-review {"autoInjectReview":true}`,
		`POST /api/v1/sessions/demo-1/pr/claim {"pr":"https://github.com/aoagents/agent-orchestrator/pull/142","allowTakeover":true}`,
	}
	if got := requests(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests=%#v want %#v", got, want)
	}
	if !strings.Contains(out, "taken over: automatic fixing of CI failures, merge conflicts and review comments is on") {
		t.Fatalf("unexpected output: %s", out)
	}
}

// A refused review claim must not leave the session's switches off, because
// they cover every PR the session owns.
func TestSessionClaimPRReview_RestoresSwitchesWhenTheClaimIsRefused(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, requests := reviewClaimServer(t, true)
	writeRunFileFor(t, cfg, srv)

	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "demo-1", "142", "--no-takeover", "--review")
	if err == nil || !strings.Contains(err.Error(), "already claimed by active session demo-2") {
		t.Fatalf("err=%v, want the refused claim", err)
	}
	want := []string{
		"GET /api/v1/sessions/demo-1",
		"GET /api/v1/projects/demo",
		"GET /api/v1/sessions/demo-1",
		`PATCH /api/v1/sessions/demo-1/auto-inject-ci {"autoInjectCI":false}`,
		`PATCH /api/v1/sessions/demo-1/auto-inject-review {"autoInjectReview":false}`,
		`PUT /api/v1/sessions/demo-1/auto-review {"enabled":false}`,
		`POST /api/v1/sessions/demo-1/pr/claim {"pr":"https://github.com/aoagents/agent-orchestrator/pull/142","allowTakeover":false}`,
		`PATCH /api/v1/sessions/demo-1/auto-inject-ci {"autoInjectCI":true}`,
		`PATCH /api/v1/sessions/demo-1/auto-inject-review {"autoInjectReview":true}`,
		`PUT /api/v1/sessions/demo-1/auto-review {"enabled":true}`,
	}
	if got := requests(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests=%#v want %#v", got, want)
	}
}

// "turn failed" replaces only the idle label: a working, exited or unknown
// ("-") agent keeps its state, and `session get` shows the error.
func TestSessionActivityLabelShowsTurnFailedOnlyInPlaceOfIdle(t *testing.T) {
	for _, tc := range []struct {
		state, lastTurnError, provision, want string
	}{
		{state: "idle", lastTurnError: "boom", want: "turn failed"},
		{state: "", lastTurnError: "boom", want: "-"},
		{state: "working", lastTurnError: "boom", want: "working"},
		{state: "exited", lastTurnError: "boom", want: "exited"},
		{state: "idle", want: "idle"},
		{state: "idle", lastTurnError: "boom", provision: "failed", want: "start failed"},
	} {
		sess := sessionDTO{LastTurnError: tc.lastTurnError, ProvisionState: tc.provision}
		sess.Activity.State = tc.state
		if got := sessionActivityLabel(sess); got != tc.want {
			t.Errorf("state=%q error=%q provision=%q: label %q, want %q", tc.state, tc.lastTurnError, tc.provision, got, tc.want)
		}
	}
}

// A provider error that arrived as a JSON body reads as its message in the
// text view; anything that is not such a body is shown unchanged.
func TestReadableTurnError(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{`{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The 'model-x' model is not supported.","code":"model_not_found"}}`, "The 'model-x' model is not supported. (model_not_found)"},
		{"{\"error\":{\"message\":\"The 'model-x' model is not supported.\",\"code\":\"model_not_found\"}}\n\nChoose another model.", "The 'model-x' model is not supported. (model_not_found) Choose another model."},
		{`{"message":"rate limited"}`, "rate limited"},
		{`{"error":{"message":"model_not_found: bad model","code":"model_not_found"}}`, "model_not_found: bad model"},
		{"model_not_found: 'model-x' is not supported", "model_not_found: 'model-x' is not supported"},
		{`{"unexpected":true}`, `{"unexpected":true}`},
		{`{not json`, `{not json`},
		{"  spaced  ", "spaced"},
		{"", ""},
	} {
		if got := readableTurnError(tc.raw); got != tc.want {
			t.Errorf("readableTurnError(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

// With --include-terminated the list request already returns terminated
// sessions (no separate count). A project whose only orchestrator is
// terminated must still read "(no active sessions)", not as if a live
// orchestrator were hidden.
func TestSessionList_IncludeTerminatedCountsTerminatedOrchestratorAsNotLive(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodGet || r.URL.Path != "/api/v1/sessions" || r.URL.Query().Has("active") {
			http.NotFound(w, r)
			return
		}
		_, _ = io.WriteString(w, `{"sessions":[`+sessionJSON("demo-orch-old", "demo", "orchestrator", "terminated", true)+`]}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{
		ProcessAlive: func(int) bool { return true },
	}, "session", "ls", "--project", "demo", "--include-terminated")
	if err != nil {
		t.Fatalf("session ls failed: %v\nstderr=%s", err, errOut)
	}
	if !strings.Contains(out, "(no active sessions)") || strings.Contains(out, "worker sessions") {
		t.Fatalf("a terminated orchestrator read as a live hidden one:\n%s", out)
	}
	if !strings.Contains(out, "1 terminated orchestrator session hidden. Use --all --include-terminated to show.") {
		t.Fatalf("hint for the terminated orchestrator missing:\n%s", out)
	}
}
