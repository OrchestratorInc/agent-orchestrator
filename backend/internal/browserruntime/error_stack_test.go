package browserruntime_test

import (
	"testing"

	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
)

func TestReadRuntimeTokenEmptyCarriesOriginStack(t *testing.T) {
	_, err := browserruntime.ReadRuntimeToken(strings.NewReader("\n"))
	errorstest.RequireOriginStack(t, err, "browserruntime")
}
