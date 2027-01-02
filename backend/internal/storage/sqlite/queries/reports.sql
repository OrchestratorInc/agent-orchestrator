-- name: CreateReport :one
INSERT INTO reports (
    id, session_id, project_id, state, note, message, created_at, available_at,
    settlement_deadline, repeat_count, target_session_id, delivery_state, audience, audience_session_id, follow_up_id
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: EscalateNewestQuestion :execrows
-- Hands a session's newest question, stuck or blocked report on to the user, once.
UPDATE reports
SET escalated_at = COALESCE(escalated_at, sqlc.arg(escalated_at))
WHERE id = (
    SELECT q.id FROM reports q
    WHERE q.session_id = sqlc.arg(session_id) AND q.state IN ('needs_input', 'stuck', 'blocked')
    ORDER BY q.created_at DESC, q.id DESC
    LIMIT 1
);

-- name: CreateReportOutput :exec
INSERT INTO report_outputs (report_id, position, kind, reference, label)
VALUES (?, ?, ?, ?, ?);

-- name: GetReport :one
SELECT * FROM reports WHERE id = ?;

-- name: ListReportOutputs :many
SELECT * FROM report_outputs WHERE report_id = ? ORDER BY position;

-- name: ListReportsBySession :many
SELECT * FROM reports WHERE session_id = ? ORDER BY created_at, id;

-- name: ListReportedPRURLs :many
SELECT o.reference FROM report_outputs o
JOIN reports r ON r.id = o.report_id
WHERE r.session_id = ? AND o.kind = 'pr_created'
ORDER BY r.created_at, r.id, o.position;

-- name: ListReportsByProject :many
SELECT * FROM reports WHERE project_id = ? ORDER BY created_at, id;

-- name: ListPendingReportSchedule :many
SELECT * FROM reports
WHERE delivery_state = 'pending'
ORDER BY available_at, created_at, id
LIMIT ?;

-- name: ListPendingReportsByProjectSchedule :many
SELECT * FROM reports
WHERE project_id = ? AND target_session_id = ? AND delivery_state = 'pending'
ORDER BY available_at, created_at, id
LIMIT ?;

-- name: ListPendingReportsOfDoneProjects :many
SELECT * FROM reports
WHERE delivery_state = 'pending' AND (project_id, target_session_id) IN (
  SELECT project_id, target_session_id FROM reports
  WHERE delivery_state = 'pending' AND state = 'done' AND filter_decision IS NOT 'ride_along'
)
ORDER BY project_id, target_session_id, available_at, created_at, id;

-- name: AssignPendingReportsToBatch :exec
UPDATE reports
SET delivery_batch_id = sqlc.arg(delivery_batch_id)
WHERE project_id = sqlc.arg(project_id) AND target_session_id = sqlc.arg(target_session_id)
  AND delivery_state = 'pending' AND delivery_batch_id = '';

-- name: ClaimPendingReportsByBatch :many
UPDATE reports
SET delivery_state = 'claimed', claim_token = sqlc.arg(claim_token),
    claimed_at = sqlc.arg(claimed_at), delivery_attempts = delivery_attempts + 1,
    last_error = ''
WHERE project_id = sqlc.arg(project_id) AND delivery_state = 'pending'
  AND delivery_batch_id = sqlc.arg(delivery_batch_id)
RETURNING *;

-- name: AcknowledgeReportBatch :many
UPDATE reports
SET delivery_state = 'acknowledged', acknowledged_at = sqlc.arg(acknowledged_at),
    delivered_turn_id = sqlc.arg(delivered_turn_id)
WHERE project_id = sqlc.arg(project_id) AND delivery_state = 'claimed'
  AND claim_token = sqlc.arg(claim_token)
RETURNING *;

-- name: ReleaseReportBatch :many
UPDATE reports
SET delivery_state = 'pending',
    available_at = CASE WHEN filter_decision = 'ride_along' THEN available_at ELSE min(available_at, sqlc.arg(available_at)) END,
    claim_token = '', claimed_at = NULL, last_error = sqlc.arg(last_error)
WHERE project_id = sqlc.arg(project_id) AND delivery_state = 'claimed'
  AND claim_token = sqlc.arg(claim_token)
RETURNING *;

-- name: DeferReportBatch :many
UPDATE reports
SET delivery_state = 'pending', available_at = max(available_at, sqlc.arg(available_at)),
    claim_token = '', claimed_at = NULL, last_error = sqlc.arg(last_error)
WHERE project_id = sqlc.arg(project_id) AND delivery_state = 'claimed'
  AND claim_token = sqlc.arg(claim_token)
RETURNING *;

-- name: FailReportBatch :many
UPDATE reports
SET delivery_state = 'failed', claim_token = '', claimed_at = NULL, last_error = sqlc.arg(last_error)
WHERE project_id = sqlc.arg(project_id) AND delivery_state = 'claimed'
  AND claim_token = sqlc.arg(claim_token)
RETURNING *;

-- name: GetReportInterrupt :one
SELECT last_interrupted_at FROM report_worker_interrupts WHERE session_id = ?;

-- name: PutReportInterrupt :exec
INSERT INTO report_worker_interrupts (session_id, last_interrupted_at)
VALUES (?, ?)
ON CONFLICT(session_id) DO UPDATE SET last_interrupted_at = excluded.last_interrupted_at;

-- name: ListPendingReports :many
SELECT * FROM reports
WHERE delivery_state = 'pending' AND available_at <= ?
ORDER BY created_at, id
LIMIT ?;

-- name: ClaimReport :one
UPDATE reports
SET delivery_state = 'claimed', claim_token = sqlc.arg(claim_token),
    claimed_at = sqlc.arg(claimed_at), delivery_attempts = delivery_attempts + 1,
    last_error = ''
WHERE id = sqlc.arg(id) AND delivery_state = 'pending' AND available_at <= sqlc.arg(claimed_at)
RETURNING *;

-- name: AcknowledgeReport :one
UPDATE reports
SET delivery_state = 'acknowledged', acknowledged_at = sqlc.arg(acknowledged_at)
WHERE id = sqlc.arg(id) AND delivery_state = 'claimed' AND claim_token = sqlc.arg(claim_token)
RETURNING *;

-- name: ReleaseReport :one
UPDATE reports
SET delivery_state = 'pending', available_at = sqlc.arg(available_at),
    claim_token = '', claimed_at = NULL, last_error = sqlc.arg(last_error)
WHERE id = sqlc.arg(id) AND delivery_state = 'claimed' AND claim_token = sqlc.arg(claim_token)
RETURNING *;

-- name: RequeueClaimedReports :execrows
UPDATE reports
SET delivery_state = 'pending', claim_token = '', claimed_at = NULL,
    last_error = 'delivery claim recovered after daemon restart'
WHERE delivery_state = 'claimed';

-- name: IncrementUnacknowledgedReportBatch :many
UPDATE reports
SET unacknowledged_attempts = unacknowledged_attempts + 1
WHERE project_id = sqlc.arg(project_id) AND delivery_state = 'claimed'
  AND claim_token = sqlc.arg(claim_token)
RETURNING unacknowledged_attempts;

-- name: AbandonSubagentReports :exec
-- What subagents had for a session that was stopped or has ended.
UPDATE reports
SET delivery_state = 'abandoned'
WHERE target_session_id = sqlc.arg(target_session_id) AND delivery_state = 'pending'
  AND session_id IN (SELECT id FROM sessions WHERE kind = 'subagent');

-- name: AbandonReportsFrom :exec
UPDATE reports
SET delivery_state = 'abandoned'
WHERE session_id = sqlc.arg(session_id) AND state = sqlc.arg(state) AND delivery_state = 'pending';

-- name: AwaitsSubagents :one
-- A subagent owes a result until it has reported on its newest turn, and the
-- session awaits it until that report is delivered.
SELECT EXISTS (
    SELECT 1 FROM sessions child
    WHERE child.parent_session_id = sqlc.arg(session_id) AND child.kind = 'subagent' AND child.is_terminated = 0 AND child.started_by_user = 0
      AND NOT EXISTS (
          SELECT 1 FROM reports r
          WHERE r.session_id = child.id AND r.id IN ('subagent:start:' || child.id, 'subagent:' || (
              SELECT m.turn_id FROM conversations c
              JOIN conversation_messages m ON m.conversation_id = c.id
              JOIN conversation_turns t ON t.id = m.turn_id
              WHERE c.session_id = child.id
                AND t.rolled_back_at IS NULL AND t.promoted_to_turn_id IS NULL AND t.state <> 'cancelled'
              GROUP BY m.turn_id ORDER BY MIN(m.sequence) DESC LIMIT 1
          ))
      )
) OR EXISTS (
    SELECT 1 FROM reports r
    JOIN sessions child ON child.id = r.session_id AND child.kind = 'subagent'
    WHERE r.target_session_id = CAST(sqlc.arg(session_id) AS TEXT) AND r.delivery_state IN ('pending', 'claimed')
);

-- name: ListReportClaimsBySessions :many
-- Each listed session's newest report that makes a claim (done, needs input,
-- stuck, blocked, a checkpoint), marked is_latest, and its newest question,
-- stuck or blocked report, which a later checkpoint may only restate; one row when they are the
-- same report. A message-only report makes no claim, nor does a silent one,
-- which Orchestrator files when a worker stopped without reporting, nor a
-- 'question:' one, which it files for a question the worker shows in its chat. A question,
-- stuck or blocked report is marked answered once a person or another session has messaged the
-- session since; AO's own nudges and follow-ups (automation with no sender
-- session) do not answer it. A message counts from when it reached the
-- session: its turn's start, or for one drained into a running turn, when its
-- own turn was settled; one queued while the agent was busy may predate the
-- report and still answer it. Another session's message answers it only when
-- sent to that session alone: a broadcast, its sender messaging five or more
-- other sessions within a minute either side (an orchestrator nudging every
-- agent after a restart), answers no one's question. The newest such message
-- is read from the end of the conversation, so the scan stops at the first.
WITH wanted_session AS (
    SELECT CAST(j.value AS TEXT) AS session_id
    FROM json_each(?) AS j
)
SELECT r.session_id, r.state, r.note, r.created_at, r.audience, r.audience_session_id, r.escalated_at,
    CAST(NOT EXISTS (
        SELECT 1
        FROM reports newer
        WHERE newer.session_id = r.session_id
          AND newer.state NOT IN ('', 'silent') AND newer.id NOT LIKE 'question:%'
          AND (newer.created_at > r.created_at
               OR (newer.created_at = r.created_at AND newer.id > r.id))
    ) AS INTEGER) AS is_latest,
    CAST(CASE WHEN r.state IN ('needs_input', 'stuck', 'blocked') THEN COALESCE((
        SELECT COALESCE(t.started_at, t.completed_at, m.created_at)
        FROM conversations c
        JOIN conversation_messages m ON m.conversation_id = c.id
        LEFT JOIN conversation_turns t ON t.id = m.turn_id
        WHERE c.session_id = r.session_id
          AND m.role = 'user'
          AND (m.origin = 'human' OR m.authored_by_user = 1
               OR (COALESCE(m.sender_session_id, '') <> '' AND m.sender_session_id <> r.session_id
                   AND (
                       SELECT COUNT(DISTINCT o.conversation_id)
                       FROM conversation_messages o
                       WHERE o.sender_session_id = m.sender_session_id
                         AND o.sender_session_id <> ''
                         AND o.conversation_id <> m.conversation_id
                         AND o.created_at >= datetime(substr(m.created_at, 1, 19), '-60 seconds')
                         AND o.created_at < datetime(substr(m.created_at, 1, 19), '+61 seconds')
                   ) < 5))
        ORDER BY m.sequence DESC
        LIMIT 1
    ), '') > r.created_at ELSE 0 END AS INTEGER) AS answered
FROM reports r
JOIN wanted_session ON wanted_session.session_id = r.session_id
WHERE r.state NOT IN ('', 'silent') AND r.id NOT LIKE 'question:%'
  AND (
      NOT EXISTS (
          SELECT 1
          FROM reports newer
          WHERE newer.session_id = r.session_id
            AND newer.state NOT IN ('', 'silent') AND newer.id NOT LIKE 'question:%'
            AND (newer.created_at > r.created_at
                 OR (newer.created_at = r.created_at AND newer.id > r.id))
      )
      OR (
          r.state IN ('needs_input', 'stuck', 'blocked')
          AND NOT EXISTS (
              SELECT 1
              FROM reports newer
              WHERE newer.session_id = r.session_id
                AND newer.state IN ('needs_input', 'stuck', 'blocked') AND newer.id NOT LIKE 'question:%'
                AND (newer.created_at > r.created_at
                     OR (newer.created_at = r.created_at AND newer.id > r.id))
          )
      )
  );

-- name: ListPendingReportsBySession :many
SELECT * FROM reports
WHERE session_id = ? AND delivery_state = 'pending'
ORDER BY created_at, id;

-- name: GetLatestReportBySession :one
SELECT * FROM reports
WHERE session_id = ?
ORDER BY created_at DESC, id DESC
LIMIT 1;

-- name: SetReportFilterDecision :execrows
UPDATE reports
SET filter_decision = sqlc.arg(filter_decision), filter_reason = sqlc.arg(filter_reason),
    available_at = sqlc.arg(available_at)
WHERE id = sqlc.arg(id) AND delivery_state = 'pending';

-- name: RetireFilteredReport :execrows
UPDATE reports
SET delivery_state = 'acknowledged', claim_token = sqlc.arg(claim_token),
    claimed_at = sqlc.arg(retired_at), acknowledged_at = sqlc.arg(retired_at),
    filter_decision = sqlc.arg(filter_decision), filter_reason = sqlc.arg(filter_reason)
WHERE id = sqlc.arg(id) AND delivery_state = 'pending';

-- name: AddReportRepeats :execrows
UPDATE reports
SET repeat_count = repeat_count + sqlc.arg(repeats)
WHERE id = sqlc.arg(id) AND delivery_state = 'pending';

-- name: ListRideAlongReportsCreatedBefore :many
SELECT id, project_id FROM reports
WHERE delivery_state = 'pending' AND filter_decision = 'ride_along' AND state IN ('checkpoint', 'waiting', 'silent') AND created_at <= sqlc.arg(cutoff)
  AND filter_reason IS NOT sqlc.arg(held_reason)
ORDER BY created_at, id;

-- name: ListWaitingDoneReports :many
SELECT * FROM reports
WHERE delivery_state = 'pending' AND state = 'done' AND filter_decision = 'ride_along'
ORDER BY project_id, created_at, id;

-- name: GetRecentDeliveredReportBySessionState :one
SELECT * FROM reports
WHERE session_id = sqlc.arg(session_id) AND state = sqlc.arg(state) AND delivery_state = 'acknowledged'
  AND acknowledged_at >= sqlc.arg(since) AND filter_decision IS NOT 'hold'
ORDER BY acknowledged_at DESC, id DESC
LIMIT 1;

-- name: HoldPendingProjectReports :execrows
UPDATE reports
SET filter_decision = 'ride_along',
    filter_reason = CASE WHEN filter_decision = 'ride_along' AND filter_reason NOT LIKE sqlc.arg(cooldown_pattern) THEN filter_reason ELSE sqlc.arg(filter_reason) END,
    available_at = sqlc.arg(available_at),
    delivery_batch_id = ''
WHERE project_id = sqlc.arg(project_id) AND target_session_id = '' AND delivery_state = 'pending';

-- name: ListHeldReports :many
SELECT * FROM reports
WHERE delivery_state = 'pending' AND filter_reason = sqlc.arg(filter_reason)
ORDER BY project_id, created_at, id;

-- name: ListReportIDsByProjectSince :many
-- A routine's own hidden workers are left out: their results are not a change in the project.
SELECT r.id FROM reports r
WHERE r.project_id = ? AND r.created_at > ?
  AND r.session_id NOT IN (SELECT s.id FROM sessions s WHERE s.requested_output = 'routine')
ORDER BY r.created_at, r.id;

-- name: SetReportsWakeKey :exec
UPDATE reports SET wake_key = sqlc.arg(wake_key)
WHERE id IN (sqlc.slice(ids));

-- name: ListRetainableReportIDs :many
SELECT id FROM reports
WHERE project_id = sqlc.arg(project_id) AND created_at < sqlc.arg(cutoff) AND delivery_state = 'acknowledged'
ORDER BY created_at, id
LIMIT sqlc.arg(row_limit);

-- name: DeleteReportsByIDs :execrows
DELETE FROM reports
WHERE delivery_state = 'acknowledged' AND id IN (sqlc.slice(ids));
