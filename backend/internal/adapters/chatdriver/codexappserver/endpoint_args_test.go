package codexappserver

import (
	"slices"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/harnessendpoint"
)

func TestAppServerArgsCarryCustomEndpoint(t *testing.T) {
	if got := appServerArgs(nil); !slices.Equal(got, []string{"app-server"}) {
		t.Fatalf("appServerArgs without an endpoint = %v", got)
	}
	env := envFromSlice([]string{
		harnessendpoint.CodexBaseURLEnv + "=https://gateway.example.com/v1",
		harnessendpoint.CodexAPIKeyEnv + "=sk-endpoint",
		"PATH=/usr/bin",
	})
	args := appServerArgs(env)
	if args[len(args)-1] != "app-server" || !slices.Contains(args, "model_provider='ao_endpoint'") {
		t.Fatalf("appServerArgs = %v, want endpoint overrides before app-server", args)
	}
	if strings.Contains(strings.Join(args, " "), "sk-endpoint") {
		t.Fatalf("the key must stay in env: %v", args)
	}
}

func TestAppServerArgsCarryOnlyExplicitReviewerIdentity(t *testing.T) {
	t.Setenv("AO_REVIEW_WORKER_SESSION_ID", "ambient-worker")
	t.Setenv("AO_REVIEW_HARNESS", "codex")
	if got := appServerArgs(nil); !slices.Equal(got, []string{"app-server"}) {
		t.Fatalf("ordinary Codex args inherited reviewer identity: %v", got)
	}
	env := map[string]string{
		"AO_REVIEW_SESSION_ID":        "review-session",
		"AO_REVIEW_WORKER_SESSION_ID": "actual-worker",
		"AO_REVIEW_HARNESS":           "codex",
		"AO_DATA_DIR":                 "/state with spaces",
		"AO_RUN_FILE":                 "/state with spaces/running.json",
		"AO_PORT":                     "3103",
	}
	want := []string{
		"-c", `shell_environment_policy.set.AO_PORT="3103"`,
		"-c", `shell_environment_policy.set.AO_DATA_DIR="/state with spaces"`,
		"-c", `shell_environment_policy.set.AO_RUN_FILE="/state with spaces/running.json"`,
		"-c", `shell_environment_policy.set.AO_REVIEW_WORKER_SESSION_ID="actual-worker"`,
		"-c", `shell_environment_policy.set.AO_REVIEW_HARNESS="codex"`,
		"app-server",
	}
	if got := appServerArgs(env); !slices.Equal(got, want) {
		t.Fatalf("reviewer app-server args = %v, want %v", got, want)
	}
	delete(env, "AO_REVIEW_WORKER_SESSION_ID")
	if got := appServerArgs(env); !slices.Contains(got, `shell_environment_policy.set.AO_REVIEW_WORKER_SESSION_ID=""`) {
		t.Fatalf("reviewer app-server args did not clear ambient worker identity: %v", got)
	}
	delete(env, "AO_REVIEW_SESSION_ID")
	if got := appServerArgs(env); !slices.Equal(got, []string{"app-server"}) {
		t.Fatalf("ordinary Codex args inherited reviewer identity: %v", got)
	}
}
