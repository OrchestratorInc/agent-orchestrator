package filesnapshot_test

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/filesnapshot"
)

func TestPlanOutsideARepositoryCarriesOriginStack(t *testing.T) {
	_, err := filesnapshot.Plan(context.Background(), t.TempDir(), "refs/ao/none")
	if !errors.Is(err, filesnapshot.ErrNotRepository) {
		t.Fatalf("error = %v", err)
	}
	errorstest.RequireOriginStack(t, err, "filesnapshot")
	errorstest.RequireStackless(t, filesnapshot.ErrNotRepository)
}
