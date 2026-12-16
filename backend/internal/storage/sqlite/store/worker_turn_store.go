package store

import (
	"context"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// RecordWorkerTurnStarted starts a worker's latest turn at at.
func (s *Store) RecordWorkerTurnStarted(ctx context.Context, id domain.SessionID, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.RecordWorkerTurnStarted(ctx, gen.RecordWorkerTurnStartedParams{SessionID: string(id), At: nullTime(at.UTC())}); err != nil {
		return errors.Errorf("record turn start of %s: %w", id, err)
	}
	return nil
}

// RecordWorkerTurnEnded ends a worker's latest turn at at.
func (s *Store) RecordWorkerTurnEnded(ctx context.Context, id domain.SessionID, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.RecordWorkerTurnEnded(ctx, gen.RecordWorkerTurnEndedParams{SessionID: string(id), At: nullTime(at.UTC())}); err != nil {
		return errors.Errorf("record turn end of %s: %w", id, err)
	}
	return nil
}

// ListWorkerTurns returns every worker's latest turn, keyed by session.
func (s *Store) ListWorkerTurns(ctx context.Context) (map[domain.SessionID]domain.WorkerTurn, error) {
	rows, err := s.qr.ListWorkerTurns(ctx)
	if err != nil {
		return nil, errors.Errorf("list worker turns: %w", err)
	}
	out := make(map[domain.SessionID]domain.WorkerTurn, len(rows))
	for _, r := range rows {
		id := domain.SessionID(r.SessionID)
		out[id] = domain.WorkerTurn{SessionID: id, StartedAt: timeFromNull(r.TurnStartedAt), EndedAt: timeFromNull(r.TurnEndedAt)}
	}
	return out, nil
}
