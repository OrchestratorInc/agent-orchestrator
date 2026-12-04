//go:build !e2e

package cli

import (
	"os"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/testenv"
)

func TestMain(m *testing.M) {
	testenv.ClearSession()
	// Tests run inside coding agents too; their environment tags would route
	// `ao task start` to one worker. Tests that need a caller set it.
	_ = os.Unsetenv(registry.CallerAIAgentEnv)
	for _, tag := range registry.CallerEnvTags {
		_ = os.Unsetenv(tag.Env)
	}
	os.Exit(m.Run())
}
