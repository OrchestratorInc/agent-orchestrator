package providerkeys

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := Check(context.Background(), "", "")
	errorstest.RequireOriginStack(t, err, "providerkeys")
	errorstest.RequireStackless(t, ErrUserValue)
	errorstest.RequireStackless(t, ErrAlreadySet)
}
