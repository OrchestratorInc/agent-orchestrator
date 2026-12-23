package mcpserver

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestCanvasSessionPathErrorCarriesOriginStack(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	_, err := canvasSessionPath()
	errorstest.RequireOriginStack(t, err, "mcpserver")
}
