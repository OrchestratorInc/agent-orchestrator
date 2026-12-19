package settings

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := (&Service{}).UpdateHarnessDefault(context.Background(), domain.AgentHarness("not-a-harness"), nil, nil)
	errorstest.RequireOriginStack(t, err, "service/settings")
	errorstest.RequireStackless(t, ErrUnknownHarness)
	if !errors.Is(err, ErrUnknownHarness) {
		t.Fatalf("lost the harness sentinel: %v", err)
	}
}
