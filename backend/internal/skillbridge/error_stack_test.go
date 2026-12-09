package skillbridge

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := Sync(context.Background(), Config{Dir: "relative"})
	errorstest.RequireOriginStack(t, err, "skillbridge")
}
