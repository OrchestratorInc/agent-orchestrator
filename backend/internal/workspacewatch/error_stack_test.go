package workspacewatch_test

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/workspacewatch"
)

func TestWatchWithoutRootsCarriesOriginStack(t *testing.T) {
	_, err := workspacewatch.Watch(context.Background())
	errorstest.RequireOriginStack(t, err, "workspacewatch")
}
