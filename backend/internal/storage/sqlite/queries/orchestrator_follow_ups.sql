-- name: CreateOrchestratorFollowUp :one
INSERT INTO orchestrator_follow_ups (
    id, project_id, kind, target_session_id, due_at, match_state, instruction,
    created_by_session_id, created_at, target_kind, match_event, fire_mode, related_ref, max_attempts,
    match_source, match_kind, match_subject
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

-- name: ListOpenOrchestratorTimersBySession :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'open' AND kind = 'timer' AND target_kind = 'worker' AND target_session_id = ?
ORDER BY created_at, id;

-- name: ListOpenUserFollowUps :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'open' AND target_kind = 'user'
ORDER BY created_at, id;

-- name: RearmOrchestratorFollowUp :execrows
UPDATE orchestrator_follow_ups
SET attempts = attempts + 1, due_at = sqlc.arg(due_at)
WHERE id = sqlc.arg(id) AND status = 'open';

-- name: CountOrchestratorFollowUpAttempt :execrows
UPDATE orchestrator_follow_ups
SET attempts = attempts + 1
WHERE id = sqlc.arg(id);

-- name: ListOpenExternalWatchesByProject :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'open' AND match_source = 'external' AND project_id = ?
ORDER BY created_at, id;

-- name: ListOpenExternalWatches :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'open' AND match_source = 'external'
ORDER BY created_at, id;

-- name: FireExternalWatch :execrows
UPDATE orchestrator_follow_ups
SET status = 'fired', closed_at = sqlc.arg(closed_at), fired_event_id = sqlc.arg(fired_event_id)
WHERE id = sqlc.arg(id) AND status = 'open' AND match_source = 'external';

-- name: CloseExternalWatchesOnSubject :many
UPDATE orchestrator_follow_ups
SET status = 'canceled', closed_at = sqlc.arg(closed_at), closed_reason = sqlc.arg(closed_reason)
WHERE project_id = sqlc.arg(project_id) AND match_subject = sqlc.arg(match_subject)
  AND status = 'open' AND match_source = 'external'
RETURNING id;

-- name: ListFiredExternalWatchesByEvents :many
SELECT * FROM orchestrator_follow_ups
WHERE status = 'fired' AND match_source = 'external' AND fired_event_id IN (sqlc.slice(event_ids))
ORDER BY created_at, id;
