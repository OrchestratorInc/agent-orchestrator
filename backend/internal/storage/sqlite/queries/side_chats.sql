-- name: ListSideChats :many
SELECT c.*, EXISTS (
    SELECT 1 FROM side_chat_items AS i
    WHERE i.side_id = c.id AND i.state IN ('queued', 'running')
) AS has_work
FROM side_chats AS c
WHERE c.session_id = ? AND c.closed = FALSE;

-- name: GetSideChat :one
SELECT c.*, EXISTS (
    SELECT 1 FROM side_chat_items AS i
    WHERE i.side_id = c.id AND i.state IN ('queued', 'running')
) AS has_work
FROM side_chats AS c
WHERE c.id = ?;

-- name: ListUnfinishedSideChats :many
SELECT * FROM side_chats
WHERE closed = TRUE
   OR id IN (SELECT side_id FROM side_chat_items WHERE state IN ('queued', 'running'));

-- name: ListSideChatItems :many
SELECT * FROM side_chat_items
WHERE side_id = ? AND kind <> 'draft'
ORDER BY kind, position;

-- name: GetSideChatDraft :one
SELECT body FROM side_chat_items WHERE side_id = ? AND kind = 'draft';

-- name: UpsertSideChat :exec
INSERT INTO side_chats (id, session_id, closed, body)
VALUES (?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET closed = excluded.closed, body = excluded.body;

-- name: UpsertSideChatItem :exec
INSERT INTO side_chat_items (side_id, kind, id, position, state, body)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (side_id, kind, id) DO UPDATE SET state = excluded.state, body = excluded.body;

-- name: DeleteSideChatItems :exec
DELETE FROM side_chat_items WHERE side_id = ?;

-- name: DeleteSideChat :exec
DELETE FROM side_chats WHERE id = ?;
