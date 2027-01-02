package process_test

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

func TestWorkingDirInvalidPIDCarriesOriginStack(t *testing.T) {
	_, err := process.WorkingDir(context.Background(), 0)
	errorstest.RequireOriginStack(t, err, "process")
	errorstest.RequireStackless(t, process.ErrWorkingDirUnsupported)
}
