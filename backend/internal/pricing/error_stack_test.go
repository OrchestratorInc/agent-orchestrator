package pricing

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := NewCache(t.TempDir()).Install(context.Background(), nil)
	errorstest.RequireOriginStack(t, err, "pricing")
	errorstest.RequireStackless(t, ErrNoCachedCatalog)
}
