package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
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
	for _, args := range [][]string{{"demo-2"}, {"demo-2", "demo-1", "--clear"}} {
		if _, _, err := executeCLI(t, deps, append([]string{"session", "set-parent"}, args...)...); ExitCode(err) != 2 {
			t.Fatalf("set-parent %v: err=%v exit=%d, want usage error", args, err, ExitCode(err))
		}
	}
}
