package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSessionTree_NestsChildrenAndMarksTerminatedAndCurrent(t *testing.T) {
	cfg := setConfigEnv(t)
	var query string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/api/v1/sessions" {
			http.NotFound(w, r)
			return
		}
		query = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		// demo-6's parent is outside the listing, so it is a root.
		_, _ = io.WriteString(w, `{"sessions":[
			{"id":"demo-3","parentSessionId":"demo-1","createdAt":"2026-06-02T11:03:00Z"},
			{"id":"demo-1","displayName":"orchestrator","createdAt":"2026-06-02T11:01:00Z"},
			{"id":"demo-4","parentSessionId":"demo-2","isTerminated":true,"createdAt":"2026-06-02T11:04:00Z"},
			{"id":"demo-2","parentSessionId":"demo-1","createdAt":"2026-06-02T11:02:00Z"},
			{"id":"demo-6","parentSessionId":"gone-1","createdAt":"2026-06-02T11:06:00Z"}]}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	t.Setenv("AO_SESSION_ID", "demo-2")

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "tree")
	if err != nil {
		t.Fatalf("session tree failed: %v\nstderr=%s", err, errOut)
	}
	if query != "" {
		t.Fatalf("query = %q, want none so terminated sessions are listed", query)
	}
	want := "demo-1  orchestrator\n" +
		"|-- demo-2  <- current\n" +
		"|   `-- demo-4  (terminated)\n" +
		"`-- demo-3\n" +
		"demo-6\n"
	if out != want {
		t.Fatalf("tree output:\n%s\nwant:\n%s", out, want)
	}

	out, errOut, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "tree", "--json")
	if err != nil {
		t.Fatalf("session tree --json failed: %v\nstderr=%s", err, errOut)
	}
	type node struct {
		ID       string `json:"id"`
		Children []node `json:"children"`
	}
	var forest []node
	if err := json.Unmarshal([]byte(out), &forest); err != nil {
		t.Fatalf("tree --json is not a JSON forest: %v\n%s", err, out)
	}
	var shape func([]node) string
	shape = func(nodes []node) string {
		parts := make([]string, 0, len(nodes))
		for _, n := range nodes {
			parts = append(parts, n.ID+"["+shape(n.Children)+"]")
		}
		return strings.Join(parts, " ")
	}
	if got := shape(forest); got != "demo-1[demo-2[demo-4[]] demo-3[]] demo-6[]" {
		t.Fatalf("tree --json shape = %s", got)
	}
}

func TestSessionSetParent_SendsParentOrClearsIt(t *testing.T) {
	cfg := setConfigEnv(t)
	var bodies []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPatch || r.URL.Path != "/api/v1/sessions/demo-2/parent" {
			http.NotFound(w, r)
			return
		}
		var in map[string]any
		_ = json.NewDecoder(r.Body).Decode(&in)
		raw, _ := json.Marshal(in)
		bodies = append(bodies, string(raw))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"session":{"id":"demo-2","parentSessionId":"demo-1"}}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	out, errOut, err := executeCLI(t, deps, "session", "set-parent", "demo-2", "demo-1")
	if err != nil || out != "demo-2 parent: demo-1\n" {
		t.Fatalf("set-parent: out=%q stderr=%q err=%v", out, errOut, err)
	}
	if out, _, err = executeCLI(t, deps, "session", "set-parent", "demo-2", "--clear"); err != nil || out != "demo-2 has no parent\n" {
		t.Fatalf("set-parent --clear: out=%q err=%v", out, err)
	}
	if want := []string{`{"parentSessionId":"demo-1"}`, `{"parentSessionId":""}`}; len(bodies) != 2 || bodies[0] != want[0] || bodies[1] != want[1] {
		t.Fatalf("request bodies = %v, want %v", bodies, want)
	}
	if out, _, err = executeCLI(t, deps, "session", "set-parent", "demo-2", "demo-1", "--json"); err != nil || !strings.Contains(out, `"parentSessionId": "demo-1"`) {
		t.Fatalf("set-parent --json: out=%q err=%v", out, err)
	}
	for _, args := range [][]string{{"demo-2"}, {"demo-2", "demo-1", "--clear"}} {
		if _, _, err := executeCLI(t, deps, append([]string{"session", "set-parent"}, args...)...); ExitCode(err) != 2 {
			t.Fatalf("set-parent %v: err=%v exit=%d, want usage error", args, err, ExitCode(err))
		}
	}
}

func TestSessionSetChildren_MovesEachAndReportsRefusals(t *testing.T) {
	cfg := setConfigEnv(t)
	var moved []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v1/sessions/demo-3/parent" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":{"code":"PARENT_SESSION_CYCLE","message":"A session cannot be its own ancestor"}}`)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/v1/sessions/") {
			moved = append(moved, r.Method+" "+r.URL.Path)
		}
		_, _ = io.WriteString(w, `{"session":{"id":"x"}}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "set-children", "demo-1", "demo-2", "demo-3", "demo-4")
	if err == nil || ExitCode(err) != 1 {
		t.Fatalf("err=%v exit=%d, want a runtime failure for the refused child", err, ExitCode(err))
	}
	if out != "demo-2 parent: demo-1\ndemo-4 parent: demo-1\n" || !strings.Contains(errOut, "demo-3") {
		t.Fatalf("out=%q stderr=%q", out, errOut)
	}
	if want := []string{"PATCH /api/v1/sessions/demo-2/parent", "PATCH /api/v1/sessions/demo-4/parent"}; len(moved) != 2 || moved[0] != want[0] || moved[1] != want[1] {
		t.Fatalf("requests = %v, want %v", moved, want)
	}
	if _, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "set-children", "demo-1"); ExitCode(err) != 2 {
		t.Fatalf("one argument: exit=%d, want usage error", ExitCode(err))
	}

	// --json prints the moved children as one value, and a refusal as one error
	// that names each refused child, with nothing on stdout.
	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "set-children", "demo-1", "demo-2", "demo-4", "--json")
	var result struct {
		ParentSessionID string   `json:"parentSessionId"`
		Moved           []string `json:"moved"`
	}
	if err != nil || json.Unmarshal([]byte(out), &result) != nil || result.ParentSessionID != "demo-1" || strings.Join(result.Moved, ",") != "demo-2,demo-4" {
		t.Fatalf("set-children --json: out=%q err=%v", out, err)
	}
	out, _, err = executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "set-children", "demo-1", "demo-2", "demo-3", "--json")
	if err == nil || out != "" || !strings.Contains(err.Error(), "demo-3") {
		t.Fatalf("set-children --json with a refusal: out=%q err=%v", out, err)
	}
}

func TestSessionKill_SendsTheChildrenChoice(t *testing.T) {
	cfg := setConfigEnv(t)
	var body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"sessionId":"demo-2","freed":true}`)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}

	if _, _, err := executeCLI(t, deps, "session", "kill", "demo-2", "--children", "reparent"); err != nil || !strings.Contains(body, `"children":"reparent"`) {
		t.Fatalf("kill --children reparent: err=%v body=%s", err, body)
	}
	if _, _, err := executeCLI(t, deps, "session", "kill", "demo-2", "--children", "orphan"); ExitCode(err) != 2 {
		t.Fatalf("bad --children: exit=%d, want usage error", ExitCode(err))
	}
}

// A dry run ends at the first move with the check's verdict, as any changing
// command does, rather than counting it as a refused move.
func TestSessionSetChildrenDryRunReportsTheVerdict(t *testing.T) {
	cfg := setConfigEnv(t)
	clearCallerEnv(t)
	t.Setenv("AO_SESSION_ID", "")
	t.Setenv(agentTokenEnv, "")
	var requests []string
	allowed := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/internal/telemetry/") {
			return
		}
		requests = append(requests, r.Method+" "+r.URL.Path)
		if r.URL.Path != accessCheckPath {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		_, _ = fmt.Fprintf(w, `{"action":"session.set_parent","allowed":%t}`, allowed)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	for _, tc := range []struct {
		allowed bool
		exit    int
	}{{true, 0}, {false, exitRefused}} {
		allowed, requests = tc.allowed, nil
		_, _, err := executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "set-children", "p-1", "c-1", "c-2", "--dry-run")
		if ExitCode(err) != tc.exit || len(requests) != 1 || requests[0] != "POST "+accessCheckPath {
			t.Fatalf("allowed=%v: exit %d (err %v), requests %q; want exit %d after only the check", tc.allowed, ExitCode(err), err, requests, tc.exit)
		}
	}
}

// set-children moves every child it can and still exits as its failures say:
// 2 for a malformed id, 5 for a refused grant.
func TestSessionSetChildrenExitsAsItsFailuresSay(t *testing.T) {
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/sessions/c-2/parent":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"session":{"id":"c-2","parentSessionId":"p-1"}}`)
		case "/api/v1/sessions/c-3/parent":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"error":"forbidden","code":"GRANT_REFUSED","message":"this grant is limited to: other"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	for _, tc := range []struct {
		child string
		exit  int
	}{{" ", 2}, {"c-3", exitRefused}} {
		out, _, err := executeCLI(t, deps, "session", "set-children", "p-1", tc.child, "c-2")
		if ExitCode(err) != tc.exit || !strings.Contains(out, "c-2 parent: p-1") || err.Error() != "1 of 2 sessions were not moved" {
			t.Fatalf("child %q: exit %d (want %d), err %v, out %q; want the other child moved", tc.child, ExitCode(err), tc.exit, err, out)
		}
	}
}
