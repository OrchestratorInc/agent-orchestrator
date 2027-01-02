package sessionartifacts

import (
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := WriteTurnArtifacts(t.TempDir(), "../turn", nil, nil, time.Time{})
	errorstest.RequireOriginStack(t, err, "sessionartifacts")
	for _, sentinel := range []error{ErrOutsideDir, ErrNotFound, ErrNotRegistrable} {
		errorstest.RequireStackless(t, sentinel)
	}
}
