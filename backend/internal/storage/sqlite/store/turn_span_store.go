package store

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// ListTurnSpans returns when the sessions' chat and terminal turns ran, for
// turns that ended at or after since or have no recorded end.
func (s *Store) ListTurnSpans(ctx context.Context, ids []domain.SessionID, since time.Time) ([]domain.TurnSpan, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	sessionIDs := make([]string, len(ids))
	currentIDs := make([]*domain.SessionID, len(ids))
	for i, id := range ids {
		sessionIDs[i] = string(id)
		currentIDs[i] = &id
	}
	at := nullTime(since.UTC())
	chat, err := s.qr.ListChatTurnSpans(ctx, gen.ListChatTurnSpansParams{SessionIds: currentIDs, Since: at})
	if err != nil {
		return nil, errors.Errorf("list chat turn spans: %w", err)
	}
	terminal, err := s.qr.ListTerminalTurnSpans(ctx, gen.ListTerminalTurnSpansParams{SessionIds: sessionIDs, Since: at})
	if err != nil {
		return nil, errors.Errorf("list terminal turn spans: %w", err)
	}
	spans := make([]domain.TurnSpan, 0, len(chat)+len(terminal))
	for _, row := range chat {
		spans = append(spans, domain.TurnSpan{SessionID: domain.SessionID(row.SessionID), StartedAt: timeFromNull(row.StartedAt), EndedAt: timeFromNull(row.CompletedAt)})
	}
	for _, row := range terminal {
		spans = append(spans, domain.TurnSpan{SessionID: domain.SessionID(row.SessionID), StartedAt: row.RequestedAt, EndedAt: timeFromNull(row.RespondedAt)})
	}
	return spans, nil
}
