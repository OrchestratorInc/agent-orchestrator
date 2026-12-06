package sessionfork

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	// A stackless snapshot failure: the fork must report where it wrapped it.
	boom := errors.New("git update-ref failed")
	s, _, _ := newService(source(), func(s *Service) { s.deps.Seeds = fakeSeeds{err: boom} })
	_, err := s.ForkTurn(context.Background(), source().ID, "req-1", "turn-4")
	errorstest.RequireOriginStack(t, err, "service/sessionfork")
	if !errors.Is(err, boom) {
		t.Fatalf("lost the snapshot cause: %v", err)
	}
}
