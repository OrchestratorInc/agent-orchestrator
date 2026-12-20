package workspacewatch_test

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/workspacewatch"
)

func TestWatchWithoutRootsCarriesOriginStack(t *testing.T) {
	_, _, err := workspacewatch.Watch(context.Background())
	errorstest.RequireOriginStack(t, err, "workspacewatch")
}
