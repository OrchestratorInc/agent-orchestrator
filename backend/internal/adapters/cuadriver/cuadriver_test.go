package cuadriver

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorOriginStack(t *testing.T) {
	err := New().runShort(context.Background(), filepath.Join(t.TempDir(), "missing-cua-driver"))
	errorstest.RequireOriginStack(t, err, "adapters/cuadriver")
}
