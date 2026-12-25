-- name: AskCloudSessionAccess :exec
INSERT INTO cloud_session_access (cloud_session_id, name, project_name, request, asked_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT (cloud_session_id) DO UPDATE
SET name = excluded.name, project_name = excluded.project_name, request = excluded.request
WHERE state = 'waiting';

-- name: GetCloudSessionAccessState :one
SELECT state FROM cloud_session_access WHERE cloud_session_id = ?;

-- name: ListWaitingCloudSessionAccess :many
SELECT * FROM cloud_session_access WHERE state = 'waiting' ORDER BY asked_at;

-- name: AnswerCloudSessionAccess :execrows
UPDATE cloud_session_access SET state = ? WHERE cloud_session_id = ? AND state = 'waiting';
