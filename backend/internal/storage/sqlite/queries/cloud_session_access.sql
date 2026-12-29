-- name: AskCloudSessionAccess :exec
INSERT INTO cloud_session_access (cloud_session_id, org_id, name, project_name, request, outside_feedback, asked_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (cloud_session_id) DO UPDATE
SET org_id = excluded.org_id, name = excluded.name, project_name = excluded.project_name, request = excluded.request,
    outside_feedback = excluded.outside_feedback, state = 'waiting',
    asked_at = CASE state WHEN 'allowed' THEN excluded.asked_at ELSE asked_at END
WHERE state = 'waiting' OR (state = 'allowed' AND excluded.outside_feedback NOT IN ('', outside_feedback));

-- name: GetCloudSessionAccessState :one
SELECT state FROM cloud_session_access WHERE cloud_session_id = ?;

-- name: ListWaitingCloudSessionAccess :many
SELECT * FROM cloud_session_access WHERE state = 'waiting' ORDER BY asked_at;

-- name: AnswerCloudSessionAccess :execrows
UPDATE cloud_session_access SET state = ? WHERE cloud_session_id = ? AND outside_feedback = ? AND state = 'waiting';

-- name: PruneCloudTaskApprovals :exec
DELETE FROM cloud_task_approvals WHERE expires_at < ?;

-- name: UseCloudTaskApproval :execrows
INSERT INTO cloud_task_approvals (id, digest, request_id, expires_at) VALUES (?, ?, ?, ?)
ON CONFLICT (id) DO NOTHING;

-- name: GetCloudTaskApproval :one
SELECT digest, request_id FROM cloud_task_approvals WHERE id = ?;
