package domain

import (
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	err := ValidateBotName(" ")
	errorstest.RequireOriginStack(t, err, "domain")
	errorstest.RequireStackless(t, ErrInvalidBotName)
	if !errors.Is(err, ErrInvalidBotName) {
		t.Fatalf("lost the validation sentinel: %v", err)
	}
}
