package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// RecordSessionReply moves a session's last reply forward to at.
func (s *Store) RecordSessionReply(ctx context.Context, id domain.SessionID, at time.Time) error {
	return s.updateSessionRead(ctx, id, func(state *domain.SessionReadState) {
		if at.After(state.ReplyAt) {
			state.ReplyAt = at
		}
	})
}

// MarkSessionRead moves a session's read position forward to upTo, the reply
// position the client showed, never past the latest reply and never back.
func (s *Store) MarkSessionRead(ctx context.Context, id domain.SessionID, upTo time.Time) error {
	return s.updateSessionRead(ctx, id, func(state *domain.SessionReadState) {
		if upTo.After(state.ReplyAt) {
			upTo = state.ReplyAt
		}
		if upTo.After(state.ReadAt) {
			state.ReadAt = upTo
		}
	})
}

// MarkSessionUnread clears a session's read position, so its last reply reads
// as new again.
func (s *Store) MarkSessionUnread(ctx context.Context, id domain.SessionID) error {
	return s.updateSessionRead(ctx, id, func(state *domain.SessionReadState) {
		state.ReadAt = time.Time{}
	})
}

// MarkSessionViewed records that a client had the session on screen at at.
func (s *Store) MarkSessionViewed(ctx context.Context, id domain.SessionID, at time.Time) error {
	if _, err := s.writeDB.ExecContext(ctx, `INSERT INTO session_reads (session_id, viewed_at)
		SELECT id, ? FROM sessions WHERE id = ?
		ON CONFLICT(session_id) DO UPDATE SET viewed_at = excluded.viewed_at`, at.UTC(), string(id)); err != nil {
		return errors.Errorf("session viewed: %w", err)
	}
	return nil
}

func (s *Store) updateSessionRead(ctx context.Context, id domain.SessionID, apply func(*domain.SessionReadState)) error {
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return errors.Errorf("session read: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	var replyAt, readAt sql.NullTime
	err = tx.QueryRowContext(ctx, `SELECT reply_at, read_at FROM session_reads WHERE session_id = ?`, string(id)).Scan(&replyAt, &readAt)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return errors.Errorf("session read: %w", err)
	}
	state := domain.SessionReadState{ReplyAt: replyAt.Time, ReadAt: readAt.Time}
	apply(&state)
	if _, err := tx.ExecContext(ctx, `INSERT INTO session_reads (session_id, reply_at, read_at)
		SELECT id, ?, ? FROM sessions WHERE id = ?
		ON CONFLICT(session_id) DO UPDATE SET reply_at = excluded.reply_at, read_at = excluded.read_at`,
		timeToNullTime(state.ReplyAt), timeToNullTime(state.ReadAt), string(id)); err != nil {
		return errors.Errorf("session read: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return errors.Errorf("session read: %w", err)
	}
	return nil
}

// SessionReadStates reads the read state of each session in ids that has one.
func (s *Store) SessionReadStates(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.SessionReadState, error) {
	out := make(map[domain.SessionID]domain.SessionReadState, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("session read states: %w", err)
	}
	rows, err := s.readDB.QueryContext(ctx, `SELECT session_id, reply_at, read_at, viewed_at FROM session_reads
		WHERE session_id IN (SELECT value FROM json_each(?))`, string(encoded))
	if err != nil {
		return nil, errors.Errorf("session read states: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id string
		var replyAt, readAt, viewedAt sql.NullTime
		if err := rows.Scan(&id, &replyAt, &readAt, &viewedAt); err != nil {
			return nil, errors.Errorf("session read states: %w", err)
		}
		out[domain.SessionID(id)] = domain.SessionReadState{ReplyAt: replyAt.Time, ReadAt: readAt.Time, ViewedAt: viewedAt.Time}
	}
	if err := rows.Err(); err != nil {
		return nil, errors.Errorf("session read states: %w", err)
	}
	return out, nil
}
