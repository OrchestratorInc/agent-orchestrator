package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// RecordSessionReplacement stores that a new session replaces an older one.
func (s *Store) RecordSessionReplacement(ctx context.Context, replacement domain.SessionReplacement) error {
	if replacement.NewSessionID == "" || replacement.OldSessionID == "" {
		return errors.New("record session replacement: both session ids are required")
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.writeDB.ExecContext(ctx, `
INSERT INTO session_replacements (new_session_id, old_session_id, created_at)
VALUES (?, ?, ?)
ON CONFLICT(new_session_id) DO NOTHING`,
		string(replacement.NewSessionID), string(replacement.OldSessionID), replacement.CreatedAt.UTC())
	if err != nil {
		return fmt.Errorf("record session replacement %s: %w", replacement.NewSessionID, err)
	}
	return nil
}

// GetSessionReplacing returns the link from a new session to the session it
// replaces. found is false for a session that replaces none.
func (s *Store) GetSessionReplacing(ctx context.Context, newID domain.SessionID) (domain.SessionReplacement, bool, error) {
	var out domain.SessionReplacement
	err := s.readDB.QueryRowContext(ctx,
		`SELECT new_session_id, old_session_id, created_at FROM session_replacements WHERE new_session_id = ?`, string(newID)).
		Scan(&out.NewSessionID, &out.OldSessionID, &out.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.SessionReplacement{}, false, nil
	}
	if err != nil {
		return domain.SessionReplacement{}, false, fmt.Errorf("get session replacement %s: %w", newID, err)
	}
	return out, true, nil
}

// ListSessionReplacedBy returns the sessions that replace an older session,
// oldest first.
func (s *Store) ListSessionReplacedBy(ctx context.Context, oldID domain.SessionID) ([]domain.SessionReplacement, error) {
	rows, err := s.readDB.QueryContext(ctx,
		`SELECT new_session_id, old_session_id, created_at FROM session_replacements WHERE old_session_id = ? ORDER BY created_at, new_session_id`, string(oldID))
	if err != nil {
		return nil, fmt.Errorf("list sessions replacing %s: %w", oldID, err)
	}
	defer func() { _ = rows.Close() }()
	var out []domain.SessionReplacement
	for rows.Next() {
		var r domain.SessionReplacement
		if err := rows.Scan(&r.NewSessionID, &r.OldSessionID, &r.CreatedAt); err != nil {
			return nil, fmt.Errorf("list sessions replacing %s: %w", oldID, err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
