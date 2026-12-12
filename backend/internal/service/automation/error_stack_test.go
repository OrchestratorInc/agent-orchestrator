package automation

import (
	"errors"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := NextOccurrence("FREQ=DAILY", "Not/AZone", time.Now())
	errorstest.RequireOriginStack(t, err, "service/automation")
	if errors.Unwrap(err) == nil {
		t.Fatal("lost the time zone cause")
	}
}
