package sessionsearch

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := openOpenCodeStore(context.Background(), t.TempDir())
	errorstest.RequireOriginStack(t, err, "service/sessionsearch")
}
