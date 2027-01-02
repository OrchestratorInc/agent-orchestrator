package pr

import (
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := requestedThreadIDs(ports.SCMReviewObservation{}, []string{"comment-1"})
	errorstest.RequireOriginStack(t, err, "service/pr")
	errorstest.RequireStackless(t, ErrThreadNotFound)
	if !errors.Is(err, ErrThreadNotFound) {
		t.Fatalf("lost the thread-not-found sentinel: %v", err)
	}
}
