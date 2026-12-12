package opencodev2

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorOriginStack(t *testing.T) {
	_, _, err := applyReviewerPolicy([]string{"opencode"}, "")
	errorstest.RequireOriginStack(t, err, "adapters/reviewer/opencodev2")
}
