package settings

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := (&Service{}).SetHarnessDefault(context.Background(), domain.AgentHarness("not-a-harness"), domain.HarnessDefault{})
	errorstest.RequireOriginStack(t, err, "service/settings")
	errorstest.RequireStackless(t, ErrUnknownHarness)
	if !errors.Is(err, ErrUnknownHarness) {
		t.Fatalf("lost the harness sentinel: %v", err)
	}
}
