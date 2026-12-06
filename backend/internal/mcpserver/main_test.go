package mcpserver

import (
	"os"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
)

// The package's tests run as a session started with the design canvas on;
// TestMCPHasNoCanvasToolsWithoutIt covers it off.
func TestMain(m *testing.M) {
	_ = os.Setenv(config.EnvCanvas, "1")
	os.Exit(m.Run())
}
