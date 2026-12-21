package store

import (
	"context"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// sessionLatestMessagesSQL reads each listed session conversation's newest
// transcript text on its active branch: the agent's latest reply, or the
// person's latest prompt before one. Turns the transcript hides (undone,
// cancelled, or folded into a later turn) are skipped, using the same rule as
// SelectConversationMessages. Only the first 600 bytes are read, which is
// all the sidebar's one line needs. The ids arrive as one JSON array. An
// Orchestrator V2 orchestrator's chat is its project's conversation, read for
// the session that currently drives it.
const sessionLatestMessagesSQL = `
SELECT CASE WHEN c.scope = 'project' THEN c.current_session_id ELSE c.session_id END, COALESCE(
  (SELECT substr(m.text, 1, 600) FROM conversation_messages m
    WHERE m.branch_id = c.active_branch_id AND m.role = 'assistant' AND trim(m.text) <> ''
    AND NOT EXISTS (SELECT 1 FROM conversation_turns d WHERE d.id = m.turn_id AND (
      d.rolled_back_at IS NOT NULL OR (d.promoted_to_turn_id IS NOT NULL AND d.batched_input = 0) OR d.state = 'cancelled'))
    ORDER BY m.sequence DESC LIMIT 1),
  (SELECT substr(m.text, 1, 600) FROM conversation_messages m
    WHERE m.branch_id = c.active_branch_id AND m.role = 'user' AND m.origin = 'human' AND trim(m.text) <> ''
    AND NOT EXISTS (SELECT 1 FROM conversation_turns d WHERE d.id = m.turn_id AND (
      d.rolled_back_at IS NOT NULL OR (d.promoted_to_turn_id IS NOT NULL AND d.batched_input = 0) OR d.state = 'cancelled'))
    ORDER BY m.sequence DESC LIMIT 1),
  '')
FROM conversations c
WHERE c.active_branch_id <> '' AND (
  (c.scope = 'session' AND c.session_id IN (SELECT value FROM json_each(?1)))
  OR (c.scope = 'project' AND c.current_session_id IN (SELECT value FROM json_each(?1))))`

// SessionLatestMessages reads, for each chat session in ids, the newest
// transcript text on its conversation's active branch: the agent's latest
// reply, or the person's latest prompt while the agent has not replied yet. A
// session without a chat conversation, or with no text yet, is absent.
func (s *Store) SessionLatestMessages(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error) {
	out := make(map[domain.SessionID]string, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("session latest messages: %w", err)
	}
	rows, err := s.readDB.QueryContext(ctx, sessionLatestMessagesSQL, string(encoded))
	if err != nil {
		return nil, errors.Errorf("session latest messages: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var id, text string
		if err := rows.Scan(&id, &text); err != nil {
			return nil, errors.Errorf("session latest messages: %w", err)
		}
		if text != "" {
			out[domain.SessionID(id)] = text
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errors.Errorf("session latest messages: %w", err)
	}
	return out, nil
}
