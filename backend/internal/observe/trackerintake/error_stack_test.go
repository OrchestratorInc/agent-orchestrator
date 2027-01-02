package trackerintake

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := SingleTrackerResolver{}.Resolve("github")
	errorstest.RequireOriginStack(t, err, "observe/trackerintake")
}
