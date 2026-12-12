package procmem

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := ParseVMStat("Pages free: 1.\n")
	errorstest.RequireOriginStack(t, err, "procmem")
	errorstest.RequireStackless(t, ErrUnsupported)
}
