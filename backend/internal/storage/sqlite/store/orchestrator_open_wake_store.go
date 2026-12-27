package store

import (
	"context"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// PutOrchestratorOpenWake records a delivered V2 wake that has no outcome yet, so a restart can still end it.
func (s *Store) PutOrchestratorOpenWake(ctx context.Context, key string, session domain.SessionID, data string, openedAt time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.PutOrchestratorOpenWake(ctx, gen.PutOrchestratorOpenWakeParams{
		WakeKey: key, SessionID: string(session), Data: data, OpenedAt: openedAt.UTC(),
	}); err != nil {
		return errors.Errorf("record open wake %s: %w", key, err)
	}
	return nil
}

// DeleteOrchestratorOpenWake forgets a wake once it has ended.
func (s *Store) DeleteOrchestratorOpenWake(ctx context.Context, key string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.DeleteOrchestratorOpenWake(ctx, key); err != nil {
		return errors.Errorf("forget open wake %s: %w", key, err)
	}
	return nil
}

// ListOrchestratorOpenWakes returns the recorded open wakes, oldest first.
func (s *Store) ListOrchestratorOpenWakes(ctx context.Context) ([]string, error) {
	wakes, err := s.qr.ListOrchestratorOpenWakes(ctx)
	if err != nil {
		return nil, errors.Errorf("list open wakes: %w", err)
	}
	return wakes, nil
}
