package reaper

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestMassDeathSentinelIsStackless(t *testing.T) {
	errorstest.RequireStackless(t, errMassDeath)
}
