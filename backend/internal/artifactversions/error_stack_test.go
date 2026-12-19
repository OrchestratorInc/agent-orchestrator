package artifactversions

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := keepBlob(t.TempDir(), "x")
	errorstest.RequireOriginStack(t, err, "artifactversions")
	errorstest.RequireStackless(t, ErrUnsettled)
	errorstest.RequireStackless(t, ErrTooLarge)
}
