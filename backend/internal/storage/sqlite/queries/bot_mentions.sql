-- name: InsertBotMention :execrows
INSERT INTO bot_mentions (origin_session_id, origin_project_id, client_message_id, origin_name,
    target_project_id, target_session_id, target_name, cloud_org_id, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT DO NOTHING;

-- name: ListPendingBotMentions :many
SELECT * FROM bot_mentions WHERE state = 'pending' ORDER BY created_at;

-- name: ListUnsharedBotReplies :many
SELECT * FROM bot_mentions
WHERE origin_project_id = ? AND state IN ('replied', 'failed') AND reply_shared = 0
ORDER BY created_at;

-- name: SettleBotMention :exec
UPDATE bot_mentions SET state = ?, reply = ?
WHERE origin_session_id = ? AND client_message_id = ? AND target_project_id = ?;

-- name: SetBotMentionNeedsInputTold :exec
UPDATE bot_mentions SET needs_input_told = ?
WHERE origin_session_id = ? AND client_message_id = ? AND target_project_id = ?;

-- name: SetBotMentionCloudSequence :exec
UPDATE bot_mentions SET cloud_sequence = ?
WHERE origin_session_id = ? AND client_message_id = ? AND target_project_id = ?;

-- name: MarkBotReplyShared :exec
UPDATE bot_mentions SET reply_shared = 1
WHERE origin_session_id = ? AND client_message_id = ? AND target_project_id = ?;

-- name: SelectBotMentionTurn :one
SELECT t.id FROM conversations c
JOIN conversation_messages m ON m.conversation_id = c.id
JOIN conversation_turns t ON t.id = m.turn_id
WHERE (c.session_id = sqlc.arg(session_id) OR c.current_session_id = sqlc.arg(session_id))
  AND m.client_message_id = sqlc.arg(client_message_id)
LIMIT 1;
