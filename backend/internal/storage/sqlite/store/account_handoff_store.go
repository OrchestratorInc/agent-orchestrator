package store

import (
	"context"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// AccountHandoffCandidateTurns lists recent failed chat turns that have no retry yet.
func (s *Store) AccountHandoffCandidateTurns(ctx context.Context, since time.Time) ([]domain.ConversationTurn, error) {
	rows, err := s.qr.SelectAccountHandoffCandidateTurns(ctx, timeToNullTime(since))
	if err != nil {
		return nil, errors.Errorf("list account handoff candidates: %w", err)
	}
	turns := make([]domain.ConversationTurn, 0, len(rows))
	for _, row := range rows {
		turns = append(turns, turnToDomain(row))
	}
	return turns, nil
}
