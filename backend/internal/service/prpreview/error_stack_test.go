package prpreview

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	errorstest.RequireStackless(t, ErrFetchFailed)
}
