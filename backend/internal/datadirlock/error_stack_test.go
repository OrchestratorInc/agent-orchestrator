package datadirlock

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := AcquireNamed(context.Background(), " ", "x.lock", 0)
	errorstest.RequireOriginStack(t, err, "datadirlock")
	errorstest.RequireStackless(t, ErrLocked)
	errorstest.RequireStackless(t, ErrUnsupported)
}
