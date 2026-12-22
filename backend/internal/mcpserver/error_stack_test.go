package mcpserver

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestCanvasSessionPathErrorCarriesOriginStack(t *testing.T) {
	setTestSession(t, "")
	_, err := canvasSessionPath()
	errorstest.RequireOriginStack(t, err, "mcpserver")
}
