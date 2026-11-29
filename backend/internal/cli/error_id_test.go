package cli

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// `ao spawn` prints the grouped error ID when the daemon sends one, and exactly
// what it printed before when the daemon sends none (an older daemon, or an
// error with no ID).
func TestSpawnPrintsTheErrorIDTheDaemonSends(t *testing.T) {
	for name, tc := range map[string]struct {
		body string
		want string
	}{
		"with an error id": {
			`{"error":"conflict","code":"WORKSPACE_CREATE_FAILED","message":"could not create the worktree","requestId":"9f2c1a","errorId":"1418000121"}`,
			"could not create the worktree (WORKSPACE_CREATE_FAILED) [error 1-418-0001-21] [request 9f2c1a]",
		},
		"without one": {
			`{"error":"conflict","code":"WORKSPACE_CREATE_FAILED","message":"could not create the worktree","requestId":"9f2c1a"}`,
			"could not create the worktree (WORKSPACE_CREATE_FAILED) [request 9f2c1a]",
		},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
					_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo"}}`)
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
					w.WriteHeader(http.StatusConflict)
					_, _ = io.WriteString(w, tc.body)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker")
			if err == nil || err.Error() != tc.want {
				t.Fatalf("ao spawn error = %v, want exactly %q", err, tc.want)
			}
			if ExitCode(err) != 1 {
				t.Fatalf("exit code = %d, want 1", ExitCode(err))
			}
		})
	}
}
