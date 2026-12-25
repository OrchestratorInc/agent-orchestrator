-- name: PutOrchestratorOpenWake :exec
INSERT INTO orchestrator_open_wakes (wake_key, session_id, data, opened_at)
VALUES (?, ?, ?, ?)
ON CONFLICT(wake_key) DO UPDATE SET
    session_id = excluded.session_id,
    data = excluded.data;

-- name: DeleteOrchestratorOpenWake :exec
DELETE FROM orchestrator_open_wakes WHERE wake_key = ?;

-- name: ListOrchestratorOpenWakes :many
SELECT data FROM orchestrator_open_wakes ORDER BY opened_at, wake_key;
