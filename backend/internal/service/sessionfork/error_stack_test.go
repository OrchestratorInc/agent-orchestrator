package sessionfork

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	s, _, _ := newService(source())
	_, err := s.RetrySpawnFork(context.Background(), source())
	errorstest.RequireOriginStack(t, err, "service/sessionfork")
}
