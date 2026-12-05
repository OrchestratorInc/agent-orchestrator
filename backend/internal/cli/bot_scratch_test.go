package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionenv"
)

// Inside a bot's session, `ao spawn` starts the bot's worker: no project is
// resolved and no repo is named. The daemon gives it every one of the bot's
// repos, or a scratch folder when the bot has none.
func TestSpawnInsideABotStartsABotWorker(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "home-1")
	t.Setenv(sessionenv.EnvBotID, "bot-1")
	t.Setenv("AO_PROJECT_ID", "")
	var requests []string
	var req map[string]any
	botDaemon(t, &requests, func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/sessions" {
			return false
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode: %v", err)
		}
		_, _ = io.WriteString(w, `{"session":{"id":"w-1","status":"working","displayName":"Research"}}`)
		return true
	})

	out, stderr, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--name", "Research", "--prompt", "Compare the three queue libraries")
	if err != nil {
		t.Fatalf("bot worker spawn: %v stderr=%s", err, stderr)
	}
	if want := []string{"POST /api/v1/sessions"}; !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests = %v, want %v", requests, want)
	}
	if req["parentSessionId"] != "home-1" || req["kind"] != "worker" || req["prompt"] != "Compare the three queue libraries" {
		t.Fatalf("spawn request = %#v", req)
	}
	for _, key := range []string{"repos", "projectId", "harness", "async"} {
		if _, ok := req[key]; ok {
			t.Fatalf("spawn request has %q: %#v", key, req)
		}
	}
	if !strings.Contains(out, "spawned session w-1") {
		t.Fatalf("output = %q", out)
	}
}

func TestSpawnInsideABotUsageErrors(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "home-1")
	t.Setenv(sessionenv.EnvBotID, "bot-1")
	t.Setenv("AO_PROJECT_ID", "")
	cases := []struct {
		name string
		args []string
		want string
	}{
		{"orchestrator", []string{"--kind", "orchestrator"}, "a bot's session starts worker sessions only"},
		{"with branch", []string{"--branch", "feat/x"}, "a bot's worker does not support --branch, --issue or --claim-pr"},
		{"with issue", []string{"--issue", "12"}, "a bot's worker does not support --branch, --issue or --claim-pr"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var requests []string
			botDaemon(t, &requests, nil)
			args := append([]string{"spawn", "--name", "w"}, tc.args...)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
			if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v exit=%d, want usage error containing %q", err, ExitCode(err), tc.want)
			}
			if len(requests) != 0 {
				t.Fatalf("requests = %v, want none", requests)
			}
		})
	}
}

// --standalone inside a bot's session keeps its usual meaning: no bot route.
func TestSpawnInsideABotWithStandaloneIsNotABotWorker(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "home-1")
	t.Setenv(sessionenv.EnvBotID, "bot-1")
	t.Setenv("AO_PROJECT_ID", "")
	var requests []string
	botDaemon(t, &requests, nil)
	_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }},
		"spawn", "--name", "w", "--standalone")
	if err == nil || !strings.Contains(err.Error(), "--agent is required with --standalone") {
		t.Fatalf("err = %v, want the standalone agent requirement", err)
	}
}
