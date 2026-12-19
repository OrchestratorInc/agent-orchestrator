package agent

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := writeGlobalCredentialAtomic(t.TempDir()+"/auth.json", nil)
	errorstest.RequireOriginStack(t, err, "service/agent")
}
