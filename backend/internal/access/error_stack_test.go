package access

import (
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	_, err := NewGrant("no-such-level", nil, time.Time{})
	errorstest.RequireOriginStack(t, err, "access")
	errorstest.RequireStackless(t, ErrTooManyTokens)
	errorstest.RequireStackless(t, ErrNotSaved)
}
