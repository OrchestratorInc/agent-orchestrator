package store

import (
	"context"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// latestMessageBatch keeps each IN list well under SQLite's variable limit.
const latestMessageBatch = 500

// latestMessageBytes is how much of a message the sidebar's one line needs;
// reading a whole long reply for every listed session would waste I/O.
const latestMessageBytes = 600

// SessionLatestMessages reads, for each chat session in ids, the newest
// transcript text on its conversation's active branch: the agent's latest
// reply, or the person's latest prompt while the agent has not replied yet.
// Only the first latestMessageBytes bytes are returned. A session without a
// chat conversation, or with no text yet, is absent from the map.
func (s *Store) SessionLatestMessages(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error) {
	out := make(map[domain.SessionID]string, len(ids))
	for start := 0; start < len(ids); start += latestMessageBatch {
		end := min(start+latestMessageBatch, len(ids))
		if err := s.sessionLatestMessagesBatch(ctx, ids[start:end], out); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (s *Store) sessionLatestMessagesBatch(ctx context.Context, ids []domain.SessionID, out map[domain.SessionID]string) error {
	if len(ids) == 0 {
		return nil
	}
	args := make([]any, 0, len(ids))
	for _, id := range ids {
		args = append(args, string(id))
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	rows, err := s.readDB.QueryContext(ctx, `
SELECT c.session_id, COALESCE(
  (SELECT substr(m.text, 1, `+strconv.Itoa(latestMessageBytes)+`) FROM conversation_messages m
    WHERE m.branch_id = c.active_branch_id AND m.role = 'assistant' AND trim(m.text) <> ''
    ORDER BY m.sequence DESC LIMIT 1),
  (SELECT substr(m.text, 1, `+strconv.Itoa(latestMessageBytes)+`) FROM conversation_messages m
    WHERE m.branch_id = c.active_branch_id AND m.role = 'user' AND m.origin = 'human' AND trim(m.text) <> ''
    ORDER BY m.sequence DESC LIMIT 1),
  '')
FROM conversations c
WHERE c.scope = 'session' AND c.active_branch_id <> '' AND c.session_id IN (`+placeholders+`)`, args...)
	if err != nil {
		return errors.Errorf("session latest messages: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id, text string
		if err := rows.Scan(&id, &text); err != nil {
			return errors.Errorf("session latest messages: %w", err)
		}
		if text != "" {
			out[domain.SessionID(id)] = text
		}
	}
	if err := rows.Err(); err != nil {
		return errors.Errorf("session latest messages: %w", err)
	}
	return nil
}
