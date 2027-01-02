package awake

import (
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := invalid("session is required")
	errorstest.RequireOriginStack(t, err, "service/awake")
	errorstest.RequireStackless(t, ErrValidation)
	if !errors.Is(err, ErrValidation) {
		t.Fatalf("lost the validation sentinel: %v", err)
	}
}
