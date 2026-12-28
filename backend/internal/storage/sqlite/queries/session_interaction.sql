-- name: RecordSessionInteraction :execrows
UPDATE sessions SET
    latest_interaction_at = sqlc.arg(interaction_at),
    updated_at = MAX(updated_at, sqlc.arg(interaction_at))
WHERE id = sqlc.arg(id)
  AND is_terminated = 0
  AND (latest_interaction_at IS NULL OR latest_interaction_at < sqlc.arg(interaction_at));

-- name: RecordSessionEngaged :exec
UPDATE sessions SET engaged_at = sqlc.arg(engaged_at)
WHERE id = sqlc.arg(id) AND (engaged_at IS NULL OR engaged_at < sqlc.arg(engaged_at));

-- name: RecordConversationEngaged :exec
UPDATE sessions SET engaged_at = sqlc.arg(engaged_at)
WHERE id = (SELECT c.session_id FROM conversations AS c WHERE c.id = sqlc.arg(conversation_id))
  AND (engaged_at IS NULL OR engaged_at < sqlc.arg(engaged_at));
