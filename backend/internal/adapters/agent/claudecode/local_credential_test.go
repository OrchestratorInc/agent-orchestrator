package claudecode

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// AO exports its saved keys to the daemon, so the caller passes what Claude
// Code's sessions do not get, and the probe must not see it either.
func TestAuthStatusForRuntimeHoldsBackWhatTheCallerWithholds(t *testing.T) {
	clearClaudeCredentialEnv(t)
	dataDir := t.TempDir()
	InvalidateAuthCache()
	t.Cleanup(InvalidateAuthCache)
	var probed map[string]string
	previousCommand := claudeAuthCommand
	claudeAuthCommand = func(_ context.Context, _, _ string, env map[string]string) (claudeCommandOutput, error) {
		probed = env
		return claudeCommandOutput{Stdout: []byte(`{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}`)}, nil
	}
	t.Cleanup(func() { claudeAuthCommand = previousCommand })
	ctx := ports.WithAuthEnvironment(context.Background(), map[string]string{"ANTHROPIC_API_KEY": ""})
	_, _, _, _ = (&Plugin{resolvedBinary: "/fixture/claude"}).AuthStatusForRuntime(ctx, dataDir)
	if value, ok := probed["ANTHROPIC_API_KEY"]; !ok || value != "" {
		t.Fatalf("probe env = %v, want ANTHROPIC_API_KEY blanked", probed)
	}
}
