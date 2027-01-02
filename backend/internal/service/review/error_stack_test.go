package review

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := reviewRequestRef(domain.PullRequest{})
	errorstest.RequireOriginStack(t, err, "service/review")
}
