package store

import (
	"context"
	"database/sql"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// ListSideChats returns a session's open side chats.
func (s *Store) ListSideChats(ctx context.Context, session domain.SessionID) ([]domain.SideChatRecord, error) {
	rows, err := s.qr.ListSideChats(ctx, string(session))
	if err != nil {
		return nil, errors.Errorf("list side chats of %s: %w", session, err)
	}
	out := make([]domain.SideChatRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.SideChatRecord{ID: row.ID, SessionID: domain.SessionID(row.SessionID), Closed: row.Closed, HasWork: row.HasWork, Body: row.Body})
	}
	return out, nil
}

// GetSideChat returns one side chat, open or closed.
func (s *Store) GetSideChat(ctx context.Context, id string) (domain.SideChatRecord, bool, error) {
	row, err := s.qr.GetSideChat(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SideChatRecord{}, false, nil
	}
	if err != nil {
		return domain.SideChatRecord{}, false, errors.Errorf("read side chat %s: %w", id, err)
	}
	return domain.SideChatRecord{ID: row.ID, SessionID: domain.SessionID(row.SessionID), Closed: row.Closed, HasWork: row.HasWork, Body: row.Body}, true, nil
}

// ListUnfinishedSideChats returns side chats with queued or running questions
// and closed ones whose provider cleanup has not finished.
func (s *Store) ListUnfinishedSideChats(ctx context.Context) ([]domain.SideChatRecord, error) {
	rows, err := s.qr.ListUnfinishedSideChats(ctx)
	if err != nil {
		return nil, errors.Errorf("list unfinished side chats: %w", err)
	}
	out := make([]domain.SideChatRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.SideChatRecord{ID: row.ID, SessionID: domain.SessionID(row.SessionID), Closed: row.Closed, Body: row.Body})
	}
	return out, nil
}

// ListSideChatItems returns the turns, messages and activities of a side chat.
func (s *Store) ListSideChatItems(ctx context.Context, id string) ([]domain.SideChatItem, error) {
	rows, err := s.qr.ListSideChatItems(ctx, id)
	if err != nil {
		return nil, errors.Errorf("list side chat items of %s: %w", id, err)
	}
	out := make([]domain.SideChatItem, 0, len(rows))
	for _, row := range rows {
		out = append(out, domain.SideChatItem{Kind: domain.SideChatItemKind(row.Kind), ID: row.ID, Position: row.Position, State: row.State, Body: row.Body})
	}
	return out, nil
}

// GetSideChatDraft returns the unsent draft of a side chat, or nil.
func (s *Store) GetSideChatDraft(ctx context.Context, id string) ([]byte, error) {
	body, err := s.qr.GetSideChatDraft(ctx, id)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, errors.Errorf("read side chat draft of %s: %w", id, err)
	}
	return body, nil
}

// SaveSideChat writes a side chat and its changed items in one transaction.
// Closing one removes all of its items.
func (s *Store) SaveSideChat(ctx context.Context, rec domain.SideChatRecord, items []domain.SideChatItem) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "save side chat "+rec.ID, func(q *gen.Queries) error {
		if err := q.UpsertSideChat(ctx, gen.UpsertSideChatParams{ID: rec.ID, SessionID: string(rec.SessionID), Closed: rec.Closed, Body: rec.Body}); err != nil {
			return err
		}
		if rec.Closed {
			return q.DeleteSideChatItems(ctx, rec.ID)
		}
		return upsertSideChatItems(ctx, q, rec.ID, items)
	})
}

// SaveSideChatItems writes changed items of a side chat in one transaction.
func (s *Store) SaveSideChatItems(ctx context.Context, id string, items []domain.SideChatItem) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "save side chat items of "+id, func(q *gen.Queries) error {
		return upsertSideChatItems(ctx, q, id, items)
	})
}

// DeleteSideChat removes a side chat and everything saved with it.
func (s *Store) DeleteSideChat(ctx context.Context, id string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.DeleteSideChat(ctx, id); err != nil {
		return errors.Errorf("delete side chat %s: %w", id, err)
	}
	return nil
}

func upsertSideChatItems(ctx context.Context, q *gen.Queries, id string, items []domain.SideChatItem) error {
	for _, item := range items {
		if err := q.UpsertSideChatItem(ctx, gen.UpsertSideChatItemParams{SideID: id, Kind: string(item.Kind), ID: item.ID, Position: item.Position, State: item.State, Body: item.Body}); err != nil {
			return err
		}
	}
	return nil
}
