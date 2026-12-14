-- name: CreateOrchestratorFollowUp :one
INSERT INTO orchestrator_follow_ups (
    id, project_id, kind, target_session_id, due_at, match_state, instruction,
    created_by_session_id, created_at
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: GetOrchestratorFollowUp :one
SELECT * FROM orchestrator_follow_ups WHERE id = ?;

-- name: ListOrchestratorFollowUpsByProject :many
SELECT * FROM orchestrator_follow_ups
WHERE project_id = ?
ORDER BY created_at, id;

-- name: ListOpenOrchestratorWatchesBySession :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'open' AND kind = 'event_watch' AND target_session_id = ?
ORDER BY created_at, id;

-- name: ListDueOrchestratorTimers :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'open' AND kind = 'timer' AND due_at <= ?
ORDER BY due_at, created_at, id;

-- name: ListTimedOutOrchestratorWatches :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'open' AND kind = 'event_watch' AND due_at IS NOT NULL AND due_at <= ?
ORDER BY due_at, created_at, id;

-- name: CloseOrchestratorFollowUp :execrows
UPDATE orchestrator_follow_ups
SET status = sqlc.arg(status), closed_at = sqlc.arg(closed_at), fired_report_id = sqlc.arg(fired_report_id)
WHERE id = sqlc.arg(id) AND status = 'open';

-- name: ListFiredOrchestratorFollowUpsByReports :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'fired' AND fired_report_id IN (sqlc.slice(report_ids))
ORDER BY created_at, id;

-- name: GetNextOrchestratorFollowUpDue :one
SELECT due_at FROM orchestrator_follow_ups
WHERE status = 'open' AND due_at IS NOT NULL
ORDER BY due_at
LIMIT 1;
