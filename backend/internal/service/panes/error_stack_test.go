package panes

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	errorstest.RequireStackless(t, ErrNoWindow)
	errorstest.RequireStackless(t, ErrTimeout)
}
