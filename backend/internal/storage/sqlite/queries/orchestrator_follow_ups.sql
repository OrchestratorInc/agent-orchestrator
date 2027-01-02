-- name: CreateOrchestratorFollowUp :one
INSERT INTO orchestrator_follow_ups (
    id, project_id, kind, target_session_id, due_at, match_state, instruction,
    created_by_session_id, created_at, target_kind, match_event, fire_mode, related_ref, max_attempts, pr_seen,
    requested_by, created_turn_id
)
VALUES (
    sqlc.arg(id), sqlc.arg(project_id), sqlc.arg(kind), sqlc.arg(target_session_id), sqlc.arg(due_at),
    sqlc.arg(match_state), sqlc.arg(instruction), sqlc.arg(created_by_session_id), sqlc.arg(created_at),
    sqlc.arg(target_kind), sqlc.arg(match_event), sqlc.arg(fire_mode), sqlc.arg(related_ref), sqlc.arg(max_attempts),
    sqlc.arg(pr_seen), sqlc.arg(requested_by),
    COALESCE((
        SELECT t.id FROM conversation_turns AS t
        WHERE t.handled_by_session_id = sqlc.arg(created_by_session_id) AND t.state = 'running'
        ORDER BY t.started_at DESC, t.requested_at DESC
        LIMIT 1
    ), '')
)
RETURNING *;

-- name: GetOrchestratorFollowUp :one
SELECT * FROM orchestrator_follow_ups WHERE id = ?;

-- name: ListOrchestratorFollowUpsByProject :many
-- A queued wake can join another turn, whose reply then answers it.
SELECT sqlc.embed(f), CAST(COALESCE(t.promoted_to_turn_id, f.fired_turn_id) AS TEXT) AS reply_turn_id
FROM orchestrator_follow_ups AS f
LEFT JOIN conversation_turns AS t ON t.id = f.fired_turn_id
WHERE f.project_id = ?
ORDER BY f.created_at, f.id;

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

-- name: ListOpenOrchestratorPRWatches :many
-- The watches to look at: not matched yet, in orchestrators that are not archived.
SELECT f.* FROM orchestrator_follow_ups AS f
JOIN projects AS p ON p.id = f.project_id
WHERE f.status = 'open' AND f.target_kind = 'pr' AND f.due_at IS NULL AND p.archived_at IS NULL
ORDER BY f.created_at, f.id;

-- name: ListOpenOrchestratorPRWatchesByProject :many
-- A project's open PR watches, matched or not, to refuse a second one for the same event.
SELECT * FROM orchestrator_follow_ups
WHERE project_id = sqlc.arg(project_id) AND status = 'open' AND target_kind = 'pr'
ORDER BY created_at, id;

-- name: RearmOrchestratorPRWatch :execrows
UPDATE orchestrator_follow_ups
SET due_at = NULL, outcome = '', attempts = attempts + 1
WHERE id = sqlc.arg(id) AND status = 'open' AND target_kind = 'pr';

-- name: CancelOpenOrchestratorPRWatchesByProject :execrows
-- The watches an orchestrator set for itself. Those the user asked for stay, and so do the ones on its workers' PRs.
UPDATE orchestrator_follow_ups
SET status = 'canceled', closed_at = sqlc.arg(closed_at)
WHERE project_id = sqlc.arg(project_id) AND status = 'open' AND target_kind = 'pr' AND requested_by = 'orchestrator'
  AND NOT (match_event = 'needs_user' AND COALESCE(json_extract(NULLIF(pr_seen, ''), '$.needs.worked'), 0));

-- name: ReopenOrchestratorPRWatchesCanceledAt :execrows
-- The watches CancelOpenOrchestratorPRWatchesByProject canceled at one time, unless the PR is watched for that event again.
-- One that had matched is still due, so its news is told.
UPDATE orchestrator_follow_ups
SET status = 'open', closed_at = NULL
WHERE orchestrator_follow_ups.project_id = sqlc.arg(project_id) AND orchestrator_follow_ups.status = 'canceled' AND orchestrator_follow_ups.target_kind = 'pr' AND orchestrator_follow_ups.requested_by = 'orchestrator'
  AND orchestrator_follow_ups.closed_at = sqlc.arg(canceled_at)
  AND NOT EXISTS (
      SELECT 1 FROM orchestrator_follow_ups AS o
      WHERE o.project_id = orchestrator_follow_ups.project_id AND o.status = 'open' AND o.target_kind = 'pr'
        AND o.match_event = orchestrator_follow_ups.match_event AND lower(o.related_ref) = lower(orchestrator_follow_ups.related_ref)
        AND (o.match_event <> 'needs_user' OR o.requested_by = 'orchestrator')
  );

-- name: SetOrchestratorPRWatchSeen :exec
UPDATE orchestrator_follow_ups
SET pr_seen = sqlc.arg(pr_seen)
WHERE id = sqlc.arg(id) AND status = 'open';

-- name: MatchOrchestratorPRWatch :execrows
UPDATE orchestrator_follow_ups
SET due_at = sqlc.arg(due_at), outcome = sqlc.arg(outcome), pr_seen = sqlc.arg(pr_seen)
WHERE id = sqlc.arg(id) AND status = 'open' AND target_kind = 'pr' AND due_at IS NULL;

-- name: SetOrchestratorFollowUpFiredTurn :exec
UPDATE orchestrator_follow_ups
SET fired_turn_id = sqlc.arg(fired_turn_id)
WHERE id = sqlc.arg(id);

-- name: SetReportWatchesFiredTurn :exec
UPDATE orchestrator_follow_ups
SET fired_turn_id = sqlc.arg(fired_turn_id)
WHERE kind = 'event_watch' AND fired_report_id IN (sqlc.slice(report_ids));

-- name: ListWorkerTrackedPRs :many
-- PRs live workers track, as the SCM observer discovers them. Merged and closed ones count only while a watch waits on them.
SELECT sqlc.embed(pr), s.id AS worker_id, s.project_id, s.activity_state,
    CAST(s.auto_inject_ci OR s.auto_inject_review OR s.auto_inject_conflicts AS BOOLEAN) AS handled
FROM pr
JOIN sessions AS s ON s.id = pr.session_id
LEFT JOIN projects AS p ON p.id = s.project_id
WHERE s.is_terminated = 0 AND s.kind = 'worker' AND s.branch != '' AND p.archived_at IS NULL
  AND (pr.pr_state NOT IN ('merged', 'closed') OR EXISTS (
      SELECT 1 FROM orchestrator_follow_ups AS f
      WHERE f.status = 'open' AND f.target_kind = 'pr'
        AND 'https://github.com/' || replace(lower(f.related_ref), '#', '/pull/') = lower(pr.url)
  ))
ORDER BY pr.url;

-- name: ListNeedsUserPRWatches :many
-- Every needs_user watch on a PR in one project, oldest first, whatever became of it.
SELECT * FROM orchestrator_follow_ups
WHERE project_id = sqlc.arg(project_id) AND target_kind = 'pr' AND match_event = 'needs_user'
  AND lower(related_ref) = lower(sqlc.arg(related_ref))
ORDER BY created_at, id;

-- name: SetOrchestratorFollowUpInstruction :one
UPDATE orchestrator_follow_ups
SET instruction = sqlc.arg(instruction)
WHERE id = sqlc.arg(id) AND status = 'open'
RETURNING *;

-- name: ListWorkerPRsWithoutWatch :many
-- Open PRs an orchestrator's workers are fixing that no open needs_user watch of that orchestrator follows. A worker the
-- user started themselves, and a hidden routine worker, never wake the orchestrator by themselves. A PR whose worker ended
-- or released it stays listed after its watch fired, unless the watch was canceled or GitHub no longer showed the PR.
SELECT pr.url, p.id AS project_id, CAST((
    SELECT o.id FROM sessions AS o
    WHERE o.project_id = s.project_id AND o.kind = 'orchestrator' AND o.is_terminated = 0
    ORDER BY o.created_at DESC LIMIT 1
) AS TEXT) AS orchestrator_id,
    CAST(s.is_terminated = 0 AND (s.auto_inject_ci OR s.auto_inject_review OR s.auto_inject_conflicts) AS BOOLEAN) AS fixing,
    CAST(COALESCE((SELECT f.status FROM orchestrator_follow_ups AS f
      WHERE f.project_id = s.project_id AND f.match_event = 'needs_user'
        AND 'https://github.com/' || replace(lower(f.related_ref), '#', '/pull/') = lower(pr.url)
      ORDER BY f.created_at DESC, f.id DESC LIMIT 1), '') AS TEXT) AS last_status,
    CAST(COALESCE((SELECT f.pr_seen FROM orchestrator_follow_ups AS f
      WHERE f.project_id = s.project_id AND f.match_event = 'needs_user'
        AND 'https://github.com/' || replace(lower(f.related_ref), '#', '/pull/') = lower(pr.url)
      ORDER BY f.created_at DESC, f.id DESC LIMIT 1), '') AS TEXT) AS last_seen
FROM pr
JOIN sessions AS s ON s.id = pr.session_id
JOIN projects AS p ON p.id = s.project_id
WHERE s.kind = 'worker' AND s.branch != '' AND p.archived_at IS NULL
  AND pr.pr_state NOT IN ('merged', 'closed')
  AND s.started_by_user = 0 AND s.requested_output != 'routine'
  AND ((s.is_terminated = 0 AND (s.auto_inject_ci OR s.auto_inject_review OR s.auto_inject_conflicts)) OR (
      SELECT f.status = 'fired' FROM orchestrator_follow_ups AS f
      WHERE f.project_id = s.project_id AND f.match_event = 'needs_user'
        AND 'https://github.com/' || replace(lower(f.related_ref), '#', '/pull/') = lower(pr.url)
      ORDER BY f.created_at DESC, f.id DESC LIMIT 1
  ))
  AND EXISTS (SELECT 1 FROM sessions AS o WHERE o.project_id = s.project_id AND o.kind = 'orchestrator' AND o.is_terminated = 0)
  AND NOT EXISTS (
      SELECT 1 FROM orchestrator_follow_ups AS f
      WHERE f.project_id = s.project_id AND f.status = 'open' AND f.match_event = 'needs_user'
        AND 'https://github.com/' || replace(lower(f.related_ref), '#', '/pull/') = lower(pr.url)
  )
ORDER BY pr.url;
