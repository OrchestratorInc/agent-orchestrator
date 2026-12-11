package adapters

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

type manifestAdapter Manifest

func (a manifestAdapter) Manifest() Manifest { return Manifest(a) }

func TestErrorOriginStack(t *testing.T) {
	errorstest.RequireOriginStack(t, NewRegistry().Register(manifestAdapter{}), "adapters")
}
