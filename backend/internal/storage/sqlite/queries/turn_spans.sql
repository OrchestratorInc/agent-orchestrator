-- since comes before each slice: sqlc numbers it, and the slice grows.

-- name: ListChatTurnSpans :many
SELECT t.handled_by_session_id AS session_id, t.started_at, t.completed_at
FROM conversations c
JOIN conversation_turns t ON t.conversation_id = c.id
WHERE (t.completed_at >= sqlc.arg(since) OR (t.completed_at IS NULL AND t.state = 'running'))
  AND t.started_at IS NOT NULL
  AND c.current_session_id IN (sqlc.slice('session_ids'));

-- name: ListTerminalTurnSpans :many
SELECT session_id, requested_at, responded_at
FROM session_terminal_turns
WHERE (responded_at >= sqlc.arg(since) OR responded_at IS NULL)
  AND session_id IN (sqlc.slice('session_ids'));
