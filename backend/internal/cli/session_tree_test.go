package cli

import (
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
