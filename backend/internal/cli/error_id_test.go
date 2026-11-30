package cli

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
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

// `ao spawn` waits on a chat start. When that start fails in the background
// the daemon has no error body to send, so the ID comes from the session, and
// is printed in the same form. With no ID the line is exactly what it was.
func TestSpawnPrintsTheErrorIDOfABackgroundStartFailure(t *testing.T) {
	const tail = " (fix the cause, then retry with `ao session resume-agent demo-9`, or archive it with `ao session kill demo-9`)"
	for name, tc := range map[string]struct {
		session string
		want    string
	}{
		"with an error id": {
			`{"id":"demo-9","status":"working","provisionState":"failed","provisionError":"git worktree add failed","provisionErrorId":"1418000121"}`,
			"session demo-9 failed to start: git worktree add failed [error 1-418-0001-21]" + tail,
		},
		"without one": {
			`{"id":"demo-9","status":"working","provisionState":"failed","provisionError":"git worktree add failed"}`,
			"session demo-9 failed to start: git worktree add failed" + tail,
		},
		"a value that is not an error id": {
			`{"id":"demo-9","status":"working","provisionState":"failed","provisionError":"git worktree add failed","provisionErrorId":"not-an-id"}`,
			"session demo-9 failed to start: git worktree add failed" + tail,
		},
		"no reason, with an error id": {
			`{"id":"demo-9","status":"working","provisionState":"failed","provisionErrorId":"1418000121"}`,
			"session demo-9 failed to start: unknown error [error 1-418-0001-21]" + tail,
		},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			spawnStartPollInterval = time.Millisecond
			t.Cleanup(func() { spawnStartPollInterval = 500 * time.Millisecond })
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/projects/demo":
					_, _ = io.WriteString(w, `{"status":"ok","project":{"id":"demo","name":"Demo","path":"/repo/demo","repo":"https://github.com/OrchestratorInc/agent-orchestrator","defaultBranch":"main"}}`)
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/agents/readiness/ensure":
					_, _ = io.WriteString(w, authorizedAgentsJSON("codex"))
				case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
					_, _ = io.WriteString(w, `{"session":{"id":"demo-9","status":"spawning","provisionState":"provisioning"}}`)
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-9":
					_, _ = io.WriteString(w, `{"session":`+tc.session+`}`)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)

			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "spawn", "--project", "demo", "--agent", "codex", "--name", "worker", "--prompt", "fix it")
			if err == nil || err.Error() != tc.want {
				t.Fatalf("ao spawn error = %v\nwant exactly  %s", err, tc.want)
			}
		})
	}
}

// `ao session get` and `ao task` report the same background start failure as
// `ao spawn`, so they print its error ID the same way.
func TestSessionAndTaskPrintTheErrorIDOfAFailedStart(t *testing.T) {
	for name, tc := range map[string]struct{ idJSON, want string }{
		"with an error id": {`,"provisionErrorId":"1418000121"`, "git worktree add failed [error 1-418-0001-21]"},
		"without one":      {``, "git worktree add failed"},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/demo-1" {
					_, _ = io.WriteString(w, `{"session":{"id":"demo-1","projectId":"demo","kind":"worker","activity":{"state":"idle"},"status":"idle","provisionState":"failed","provisionError":"git worktree add failed"`+tc.idJSON+`}}`)
					return
				}
				http.NotFound(w, r)
			}))
			t.Cleanup(srv.Close)
			writeRunFileFor(t, cfg, srv)
			out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "get", "demo-1")
			if err != nil || !strings.Contains(out, "start failed: "+tc.want+"\n") {
				t.Fatalf("session get: err=%v stderr=%s out:\n%s", err, errOut, out)
			}

			sess := taskSession{ProvisionState: "failed", ProvisionError: "git worktree add failed"}
			if tc.idJSON != "" {
				sess.ProvisionErrorID = "1418000121"
			}
			if got := evaluateLiveTask(sess, nil, "", true).reason; got != "session failed to start: "+tc.want {
				t.Fatalf("task reason = %q, want %q", got, "session failed to start: "+tc.want)
			}
		})
	}
}
