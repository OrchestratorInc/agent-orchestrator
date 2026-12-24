package prpreview

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	errorstest.RequireStackless(t, ErrFetchFailed)
}
