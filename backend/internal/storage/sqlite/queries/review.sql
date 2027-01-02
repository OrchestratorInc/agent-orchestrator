-- name: UpsertReview :exec
INSERT INTO review (id, session_id, project_id, harness, pr_url, reviewer_handle_id, agent_session_id, reviewer_activity_state, reviewer_launch_id, interface_mode, provider_conversation_id, controller_generation, controller_error, is_archived, created_at, updated_at, workspace_checkout_run_id)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (session_id, harness) DO UPDATE SET
    project_id = excluded.project_id,
    pr_url = excluded.pr_url,
    reviewer_handle_id = excluded.reviewer_handle_id,
    agent_session_id = CASE WHEN excluded.agent_session_id != '' THEN excluded.agent_session_id ELSE review.agent_session_id END,
    reviewer_activity_state = CASE WHEN excluded.reviewer_activity_state != '' THEN excluded.reviewer_activity_state ELSE review.reviewer_activity_state END,
    reviewer_launch_id = CASE WHEN excluded.reviewer_launch_id != '' THEN excluded.reviewer_launch_id ELSE review.reviewer_launch_id END,
	interface_mode = excluded.interface_mode,
	provider_conversation_id = CASE WHEN excluded.provider_conversation_id != '' THEN excluded.provider_conversation_id ELSE review.provider_conversation_id END,
	controller_generation = CASE WHEN excluded.controller_generation != '' THEN excluded.controller_generation ELSE review.controller_generation END,
	controller_error = excluded.controller_error,
    is_archived = excluded.is_archived,
    workspace_checkout_run_id = excluded.workspace_checkout_run_id,
    updated_at = excluded.updated_at;

-- name: GetReviewBySession :one
SELECT id, session_id, project_id, harness, pr_url, reviewer_handle_id, agent_session_id, reviewer_activity_state, reviewer_launch_id, interface_mode, provider_conversation_id, controller_generation, controller_error, is_archived, created_at, updated_at, workspace_checkout_run_id
FROM review WHERE session_id = ? ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT 1;

-- name: GetReviewBySessionAndHarness :one
SELECT id, session_id, project_id, harness, pr_url, reviewer_handle_id, agent_session_id, reviewer_activity_state, reviewer_launch_id, interface_mode, provider_conversation_id, controller_generation, controller_error, is_archived, created_at, updated_at, workspace_checkout_run_id
FROM review WHERE session_id = ? AND harness = ?;

-- name: GetReviewByID :one
SELECT id, session_id, project_id, harness, pr_url, reviewer_handle_id, agent_session_id, reviewer_activity_state, reviewer_launch_id, interface_mode, provider_conversation_id, controller_generation, controller_error, is_archived, created_at, updated_at, workspace_checkout_run_id
FROM review WHERE id = ?;

-- name: ListReviewsBySession :many
SELECT id, session_id, project_id, harness, pr_url, reviewer_handle_id, agent_session_id, reviewer_activity_state, reviewer_launch_id, interface_mode, provider_conversation_id, controller_generation, controller_error, is_archived, created_at, updated_at, workspace_checkout_run_id
FROM review WHERE session_id = ? ORDER BY updated_at DESC, created_at DESC, id DESC;

-- name: ListLiveReviewerHandles :many
-- Every review row that currently owns a live TUI reviewer pane, across the
-- whole daemon: reviewer processes have no session row of their own (their
-- identity is this table's reviewer_handle_id), and a reviewer outlives the
-- worker that spawned it, so this is the only way to find one that survived
-- its worker's death.
SELECT id, session_id, harness, reviewer_handle_id, reviewer_launch_id
FROM review WHERE reviewer_handle_id != '';

-- name: SetReviewInterfaceMode :execrows
UPDATE review SET interface_mode = ?, reviewer_handle_id = CASE WHEN ? = 'chat' THEN '' ELSE reviewer_handle_id END,
    provider_conversation_id = CASE WHEN ? = 'tui' THEN '' ELSE provider_conversation_id END,
    controller_generation = CASE WHEN ? = 'chat' THEN '' ELSE controller_generation END,
    controller_error = '', updated_at = ? WHERE id = ?;

-- name: RestoreReviewLaunchState :execrows
UPDATE review SET pr_url = ?, interface_mode = ?, reviewer_handle_id = ?, agent_session_id = ?,
    reviewer_activity_state = ?, reviewer_launch_id = ?, provider_conversation_id = ?,
    controller_generation = ?, controller_error = ?, is_archived = ?, workspace_checkout_run_id = ?, updated_at = ? WHERE id = ?;

-- name: ClaimReviewChatController :execrows
UPDATE review SET provider_conversation_id = ?, controller_generation = ?, controller_error = '', updated_at = ?
WHERE id = ? AND interface_mode = 'chat' AND is_archived = FALSE;

-- name: RecordReviewChatControllerError :execrows
UPDATE review SET controller_error = ?, updated_at = ? WHERE id = ? AND interface_mode = 'chat' AND is_archived = FALSE;

-- name: ClearReviewChatController :execrows
UPDATE review SET controller_generation = '', updated_at = ? WHERE id = ? AND interface_mode = 'chat' AND is_archived = FALSE;

-- name: ListRecoverableChatReviews :many
SELECT id, session_id, project_id, harness, pr_url, reviewer_handle_id, agent_session_id, reviewer_activity_state, reviewer_launch_id, interface_mode, provider_conversation_id, controller_generation, controller_error, is_archived, created_at, updated_at, workspace_checkout_run_id
FROM review WHERE interface_mode = 'chat' AND is_archived = FALSE AND provider_conversation_id != '' ORDER BY updated_at, id;

-- name: ClearReviewerHandle :exec
UPDATE review SET reviewer_handle_id = '', updated_at = CURRENT_TIMESTAMP WHERE session_id = ?;

-- name: ClearReviewerHandleByHarness :exec
UPDATE review SET reviewer_handle_id = '', updated_at = CURRENT_TIMESTAMP WHERE session_id = ? AND harness = ?;

-- name: UpdateReviewAgentSessionID :execrows
UPDATE review SET agent_session_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?;

-- name: UpdateReviewActivity :execrows
UPDATE review SET
    agent_session_id = CASE WHEN ? != '' THEN ? ELSE agent_session_id END,
    reviewer_activity_state = CASE WHEN ? != '' THEN ? ELSE reviewer_activity_state END,
    updated_at = CURRENT_TIMESTAMP
WHERE id = ?
  AND ((? != '' AND reviewer_launch_id = ?)
    OR (? = '' AND reviewer_launch_id = ''));

-- name: InsertReviewRun :exec
INSERT INTO review_run (id, review_id, session_id, batch_id, harness, trigger_source, pr_url, target_sha, status, verdict, body, github_review_id, created_at, auto_inject_review, reviewer_model, requester_session_id, reviewer_effort, instructions)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: TransitionReviewRun :execrows
-- The one guarded write for a run's state. It changes nothing unless the run
-- is still in one of the allowed from-states, so the first actor to finish a
-- run wins and every later one sees 0 rows and treats it as a no-op.
UPDATE review_run SET
    status = sqlc.arg(to_status),
    verdict = COALESCE(NULLIF(CAST(sqlc.arg(verdict) AS TEXT), ''), verdict),
    body = COALESCE(CAST(sqlc.narg(body) AS TEXT), body),
    github_review_id = COALESCE(CAST(sqlc.narg(github_review_id) AS TEXT), github_review_id),
    findings = COALESCE(CAST(sqlc.narg(findings) AS TEXT), findings),
    publish_state = COALESCE(CAST(sqlc.narg(publish_state) AS TEXT), publish_state),
    auto_inject_review = COALESCE(CAST(sqlc.narg(auto_inject_review) AS BOOLEAN), auto_inject_review),
    reviewer_model = COALESCE(CAST(sqlc.narg(reviewer_model) AS TEXT), reviewer_model),
    reviewer_effort = COALESCE(CAST(sqlc.narg(reviewer_effort) AS TEXT), reviewer_effort),
    failure_reason = COALESCE(NULLIF(CAST(sqlc.arg(failure_reason) AS TEXT), ''), failure_reason),
    cancelled_by = COALESCE(NULLIF(CAST(sqlc.arg(cancelled_by) AS TEXT), ''), cancelled_by),
    launch_id = COALESCE(NULLIF(CAST(sqlc.arg(launch_id) AS TEXT), ''), launch_id),
    launching_at = COALESCE(sqlc.narg(launching_at), launching_at),
    started_at = COALESCE(sqlc.narg(started_at), started_at),
    first_activity_at = CASE WHEN CAST(sqlc.arg(clear_first_activity) AS BOOLEAN) THEN NULL ELSE COALESCE(sqlc.narg(first_activity_at), first_activity_at) END,
    cancel_requested_at = COALESCE(sqlc.narg(cancel_requested_at), cancel_requested_at),
    ended_at = COALESCE(sqlc.narg(ended_at), ended_at)
WHERE id = sqlc.arg(id) AND status IN (SELECT CAST(value AS TEXT) FROM json_each(CAST(sqlc.arg(from_statuses) AS TEXT)));

-- name: ResubmitReviewRunAfterFailedPublish :execrows
-- A completed run whose publication failed takes the reviewer's corrected body
-- and findings and becomes publishable again.
UPDATE review_run SET body = sqlc.arg(body), findings = sqlc.arg(findings), publish_state = 'pending', publish_error = ''
WHERE id = sqlc.arg(id) AND status = 'completed' AND publish_state = 'failed';

-- name: ClaimReviewRunPublication :execrows
-- Only one caller may post a run's review: the claim fails once another has it.
UPDATE review_run SET publish_state = 'publishing', publish_error = ''
WHERE id = ? AND status = 'completed' AND publish_state = 'pending';

-- name: FinishReviewRunPublication :exec
UPDATE review_run SET
    publish_state = sqlc.arg(publish_state),
    publish_error = sqlc.arg(publish_error),
    github_review_id = COALESCE(NULLIF(CAST(sqlc.arg(github_review_id) AS TEXT), ''), github_review_id)
WHERE id = sqlc.arg(id) AND publish_state = 'publishing';

-- name: RecoverInterruptedReviewPublications :execrows
UPDATE review_run SET publish_state = 'uncertain', publish_error = 'Orchestrator stopped before it recorded the result of the post'
WHERE publish_state = 'publishing';

-- name: TransitionReviewRunsBySession :many
-- Bulk form of TransitionReviewRun over one worker's runs, optionally scoped to
-- one reviewer harness. It returns the ids it moved.
UPDATE review_run SET
    status = sqlc.arg(to_status),
    verdict = COALESCE(NULLIF(CAST(sqlc.arg(verdict) AS TEXT), ''), verdict),
    body = COALESCE(CAST(sqlc.narg(body) AS TEXT), body),
    github_review_id = COALESCE(CAST(sqlc.narg(github_review_id) AS TEXT), github_review_id),
    auto_inject_review = COALESCE(CAST(sqlc.narg(auto_inject_review) AS BOOLEAN), auto_inject_review),
    failure_reason = COALESCE(NULLIF(CAST(sqlc.arg(failure_reason) AS TEXT), ''), failure_reason),
    cancelled_by = COALESCE(NULLIF(CAST(sqlc.arg(cancelled_by) AS TEXT), ''), cancelled_by),
    launch_id = COALESCE(NULLIF(CAST(sqlc.arg(launch_id) AS TEXT), ''), launch_id),
    launching_at = COALESCE(sqlc.narg(launching_at), launching_at),
    started_at = COALESCE(sqlc.narg(started_at), started_at),
    first_activity_at = CASE WHEN CAST(sqlc.arg(clear_first_activity) AS BOOLEAN) THEN NULL ELSE COALESCE(sqlc.narg(first_activity_at), first_activity_at) END,
    cancel_requested_at = COALESCE(sqlc.narg(cancel_requested_at), cancel_requested_at),
    ended_at = COALESCE(sqlc.narg(ended_at), ended_at)
WHERE session_id = sqlc.arg(session_id)
  AND (CAST(sqlc.arg(any_harness) AS BOOLEAN) OR harness = sqlc.arg(harness))
  AND status IN (SELECT CAST(value AS TEXT) FROM json_each(CAST(sqlc.arg(from_statuses) AS TEXT)))
RETURNING id;

-- name: TransitionReviewRunsForOlderSHA :many
-- Bulk transition for one PR's runs against any head other than target_sha.
UPDATE review_run SET
    status = sqlc.arg(to_status),
    verdict = COALESCE(NULLIF(CAST(sqlc.arg(verdict) AS TEXT), ''), verdict),
    body = COALESCE(CAST(sqlc.narg(body) AS TEXT), body),
    github_review_id = COALESCE(CAST(sqlc.narg(github_review_id) AS TEXT), github_review_id),
    auto_inject_review = COALESCE(CAST(sqlc.narg(auto_inject_review) AS BOOLEAN), auto_inject_review),
    failure_reason = COALESCE(NULLIF(CAST(sqlc.arg(failure_reason) AS TEXT), ''), failure_reason),
    cancelled_by = COALESCE(NULLIF(CAST(sqlc.arg(cancelled_by) AS TEXT), ''), cancelled_by),
    launch_id = COALESCE(NULLIF(CAST(sqlc.arg(launch_id) AS TEXT), ''), launch_id),
    launching_at = COALESCE(sqlc.narg(launching_at), launching_at),
    started_at = COALESCE(sqlc.narg(started_at), started_at),
    first_activity_at = CASE WHEN CAST(sqlc.arg(clear_first_activity) AS BOOLEAN) THEN NULL ELSE COALESCE(sqlc.narg(first_activity_at), first_activity_at) END,
    cancel_requested_at = COALESCE(sqlc.narg(cancel_requested_at), cancel_requested_at),
    ended_at = COALESCE(sqlc.narg(ended_at), ended_at)
WHERE session_id = sqlc.arg(session_id)
  AND pr_url = sqlc.arg(pr_url)
  AND target_sha != sqlc.arg(target_sha)
  AND status IN (SELECT CAST(value AS TEXT) FROM json_each(CAST(sqlc.arg(from_statuses) AS TEXT)))
RETURNING id;

-- name: MarkReviewRunsFirstActivity :execrows
-- Records the first activity signal from the launch serving a delivered run.
UPDATE review_run SET first_activity_at = sqlc.arg(at)
WHERE review_id = sqlc.arg(review_id)
  AND launch_id = sqlc.arg(launch_id)
  AND launch_id != ''
  AND status IN ('launching', 'running')
  AND first_activity_at IS NULL;

-- name: GetReviewRun :one
SELECT id, review_id, session_id, harness, pr_url, target_sha, status, verdict, body, created_at, github_review_id, delivered_at, batch_id, auto_inject_review, trigger_source, reviewer_model, worker_notice, worker_notice_attempts, worker_notice_error, worker_notice_attempted_at, failure_reason, cancelled_by, launch_id, launching_at, started_at, first_activity_at, cancel_requested_at, ended_at, requester_session_id, findings, publish_state, publish_error, reviewer_effort, instructions
FROM review_run WHERE id = ?;

-- name: GetReviewRunBySessionPRAndSHA :one
SELECT id, review_id, session_id, harness, pr_url, target_sha, status, verdict, body, created_at, github_review_id, delivered_at, batch_id, auto_inject_review, trigger_source, reviewer_model, worker_notice, worker_notice_attempts, worker_notice_error, worker_notice_attempted_at, failure_reason, cancelled_by, launch_id, launching_at, started_at, first_activity_at, cancel_requested_at, ended_at, requester_session_id, findings, publish_state, publish_error, reviewer_effort, instructions
FROM review_run WHERE session_id = ? AND pr_url = ? AND target_sha = ? ORDER BY created_at DESC LIMIT 1;

-- name: GetReviewRunBySessionPRSHAAndHarness :one
SELECT id, review_id, session_id, harness, pr_url, target_sha, status, verdict, body, created_at, github_review_id, delivered_at, batch_id, auto_inject_review, trigger_source, reviewer_model, worker_notice, worker_notice_attempts, worker_notice_error, worker_notice_attempted_at, failure_reason, cancelled_by, launch_id, launching_at, started_at, first_activity_at, cancel_requested_at, ended_at, requester_session_id, findings, publish_state, publish_error, reviewer_effort, instructions
FROM review_run WHERE session_id = ? AND pr_url = ? AND target_sha = ? AND harness = ? ORDER BY created_at DESC LIMIT 1;

-- name: ListReviewRunsBySession :many
SELECT id, review_id, session_id, harness, pr_url, target_sha, status, verdict, body, created_at, github_review_id, delivered_at, batch_id, auto_inject_review, trigger_source, reviewer_model, worker_notice, worker_notice_attempts, worker_notice_error, worker_notice_attempted_at, failure_reason, cancelled_by, launch_id, launching_at, started_at, first_activity_at, cancel_requested_at, ended_at, requester_session_id, findings, publish_state, publish_error, reviewer_effort, instructions
FROM review_run WHERE session_id = ? ORDER BY created_at DESC;

-- name: ListActiveReviewRunsBySession :many
SELECT id, review_id, session_id, harness, pr_url, target_sha, status, verdict, body, created_at, github_review_id, delivered_at, batch_id, auto_inject_review, trigger_source, reviewer_model, worker_notice, worker_notice_attempts, worker_notice_error, worker_notice_attempted_at, failure_reason, cancelled_by, launch_id, launching_at, started_at, first_activity_at, cancel_requested_at, ended_at, requester_session_id, findings, publish_state, publish_error, reviewer_effort, instructions
FROM review_run WHERE session_id = ? AND status IN ('queued', 'launching', 'running', 'cancelling') ORDER BY created_at DESC;

-- name: ListActiveReviewRuns :many
-- Every active run across the daemon, for the reaper-driven run lifecycle.
SELECT id, review_id, session_id, harness, pr_url, target_sha, status, verdict, body, created_at, github_review_id, delivered_at, batch_id, auto_inject_review, trigger_source, reviewer_model, worker_notice, worker_notice_attempts, worker_notice_error, worker_notice_attempted_at, failure_reason, cancelled_by, launch_id, launching_at, started_at, first_activity_at, cancel_requested_at, ended_at, requester_session_id, findings, publish_state, publish_error, reviewer_effort, instructions
FROM review_run WHERE status IN ('queued', 'launching', 'running', 'cancelling') ORDER BY created_at ASC, id ASC;

-- name: ListReviewRunsByBatch :many
SELECT id, review_id, session_id, harness, pr_url, target_sha, status, verdict, body, created_at, github_review_id, delivered_at, batch_id, auto_inject_review, trigger_source, reviewer_model, worker_notice, worker_notice_attempts, worker_notice_error, worker_notice_attempted_at, failure_reason, cancelled_by, launch_id, launching_at, started_at, first_activity_at, cancel_requested_at, ended_at, requester_session_id, findings, publish_state, publish_error, reviewer_effort, instructions
FROM review_run WHERE session_id = ? AND batch_id = ? ORDER BY created_at ASC, id ASC;

-- name: ListPendingReviewRunNoticesBySession :many
-- Final passes that still owe the worker a "review done" message, oldest
-- first so notices arrive in the order the passes were requested. A notice
-- whose delivery failed max_attempts times has given up and is not listed.
SELECT id, review_id, session_id, harness, pr_url, target_sha, status, verdict, body, created_at, github_review_id, delivered_at, batch_id, auto_inject_review, trigger_source, reviewer_model, worker_notice, worker_notice_attempts, worker_notice_error, worker_notice_attempted_at, failure_reason, cancelled_by, launch_id, launching_at, started_at, first_activity_at, cancel_requested_at, ended_at, requester_session_id, findings, publish_state, publish_error, reviewer_effort, instructions
FROM review_run WHERE requester_session_id = sqlc.arg(session_id) AND worker_notice = 'pending'
  AND worker_notice_attempts < sqlc.arg(max_attempts)
ORDER BY created_at ASC, id ASC;

-- name: ListSessionsWithPendingReviewRunNotices :many
-- Live workers still owed a "review done" message. Terminated sessions are
-- skipped: they cannot receive one until they are restored.
SELECT DISTINCT review_run.requester_session_id
FROM review_run
JOIN sessions ON sessions.id = review_run.requester_session_id
WHERE review_run.worker_notice = 'pending' AND review_run.worker_notice_attempts < sqlc.arg(max_attempts)
  AND NOT sessions.is_terminated;

-- name: MarkReviewRunNoticeSent :execrows
UPDATE review_run SET worker_notice = 'sent' WHERE id = ? AND worker_notice = 'pending';

-- name: ClearReviewRunNotice :execrows
UPDATE review_run SET worker_notice = '' WHERE id = ? AND worker_notice = 'pending';

-- name: RecordReviewRunNoticeFailure :execrows
-- A failed delivery keeps the notice pending and records why, for the retry
-- backoff and for diagnosis.
UPDATE review_run SET worker_notice_attempts = worker_notice_attempts + 1,
    worker_notice_error = ?, worker_notice_attempted_at = ?
WHERE id = ? AND worker_notice = 'pending';

-- name: ListCurrentHeadReviewRunsBySession :many
-- AO review passes recorded against each PR's CURRENT head commit. Passes for
-- an earlier head are excluded here so a stale run can never decide the
-- session's Kanban column. Keep the latest pass and latest settled verdict per
-- (pr, harness), at most two rows. A verdict-free rerun must not hide a posted
-- request, and the service orders verdicts across PR aliases.
-- failed_auto_runs counts every failed auto pass on that head, the number auto
-- review compares against its retry limit. auto_retry_blocked mirrors the other
-- reasons auto review will not run this head again for this harness: any
-- cancelled pass, any pass with a verdict, even if a later pass superseded it,
-- or a failure auto review must not retry (preflight_failed, cancel_unconfirmed).
SELECT review_run.id, review_run.harness, review_run.pr_url, review_run.status, review_run.verdict, review_run.created_at,
       (
           SELECT COUNT(*)
           FROM review_run failed
           WHERE failed.session_id = review_run.session_id
             AND failed.pr_url = review_run.pr_url
             AND failed.target_sha = review_run.target_sha
             AND failed.status = 'failed'
             AND failed.trigger_source = 'auto'
       ) AS failed_auto_runs,
       CAST(EXISTS (
           SELECT 1
           FROM review_run settled
           WHERE settled.session_id = review_run.session_id
             AND settled.pr_url = review_run.pr_url
             AND settled.target_sha = review_run.target_sha
             AND settled.harness = review_run.harness
             AND (settled.status = 'cancelled'
                  OR settled.verdict IN ('approved', 'changes_requested')
                  OR (settled.status = 'failed' AND settled.failure_reason IN ('preflight_failed', 'cancel_unconfirmed')))
       ) AS INTEGER) AS auto_retry_blocked
FROM review_run
JOIN pr ON pr.url = review_run.pr_url
WHERE review_run.session_id = ?
  AND pr.head_sha != ''
  AND review_run.target_sha = pr.head_sha
  AND (NOT EXISTS (
      SELECT 1
      FROM review_run newer
      WHERE newer.session_id = review_run.session_id
        AND newer.pr_url = review_run.pr_url
        AND newer.target_sha = review_run.target_sha
        AND newer.harness = review_run.harness
        AND (
            newer.created_at > review_run.created_at
            OR (newer.created_at = review_run.created_at AND newer.id > review_run.id)
        )
  ) OR (review_run.verdict IN ('approved', 'changes_requested') AND NOT EXISTS (
      SELECT 1
      FROM review_run newer
      WHERE newer.session_id = review_run.session_id
        AND newer.pr_url = review_run.pr_url
        AND newer.target_sha = review_run.target_sha
        AND newer.harness = review_run.harness
        AND newer.verdict IN ('approved', 'changes_requested')
        AND (
            newer.created_at > review_run.created_at
            OR (newer.created_at = review_run.created_at AND newer.id > review_run.id)
        )
  )));

-- name: ListCurrentHeadReviewRunsBySessions :many
-- Batch form of ListCurrentHeadReviewRunsBySession for session-list reads.
-- The latest pass and latest settled verdict per (session, pr, harness) are
-- both returned so the service can preserve a verdict across a pending rerun.
WITH wanted_session AS (
    SELECT CAST(j.value AS TEXT) AS session_id
    FROM json_each(?) AS j
)
SELECT review_run.session_id, review_run.id, review_run.harness, review_run.pr_url, review_run.status, review_run.verdict, review_run.created_at,
       (
           SELECT COUNT(*)
           FROM review_run failed
           WHERE failed.session_id = review_run.session_id
             AND failed.pr_url = review_run.pr_url
             AND failed.target_sha = review_run.target_sha
             AND failed.status = 'failed'
             AND failed.trigger_source = 'auto'
       ) AS failed_auto_runs,
       CAST(EXISTS (
           SELECT 1
           FROM review_run settled
           WHERE settled.session_id = review_run.session_id
             AND settled.pr_url = review_run.pr_url
             AND settled.target_sha = review_run.target_sha
             AND settled.harness = review_run.harness
             AND (settled.status = 'cancelled'
                  OR settled.verdict IN ('approved', 'changes_requested')
                  OR (settled.status = 'failed' AND settled.failure_reason IN ('preflight_failed', 'cancel_unconfirmed')))
       ) AS INTEGER) AS auto_retry_blocked
FROM review_run
JOIN pr ON pr.url = review_run.pr_url
JOIN wanted_session ON wanted_session.session_id = review_run.session_id
WHERE pr.head_sha != ''
  AND review_run.target_sha = pr.head_sha
  AND (NOT EXISTS (
      SELECT 1
      FROM review_run newer
      WHERE newer.session_id = review_run.session_id
        AND newer.pr_url = review_run.pr_url
        AND newer.target_sha = review_run.target_sha
        AND newer.harness = review_run.harness
        AND (
            newer.created_at > review_run.created_at
            OR (newer.created_at = review_run.created_at AND newer.id > review_run.id)
        )
  ) OR (review_run.verdict IN ('approved', 'changes_requested') AND NOT EXISTS (
      SELECT 1
      FROM review_run newer
      WHERE newer.session_id = review_run.session_id
        AND newer.pr_url = review_run.pr_url
        AND newer.target_sha = review_run.target_sha
        AND newer.harness = review_run.harness
        AND newer.verdict IN ('approved', 'changes_requested')
        AND (
            newer.created_at > review_run.created_at
            OR (newer.created_at = review_run.created_at AND newer.id > review_run.id)
        )
  )));

-- name: FailUnsubmittedReviewBatchForChatTurn :exec
UPDATE review_run SET status = 'failed', failure_reason = 'turn_ended_without_submit',
  body = CASE
    WHEN review_run.body != '' THEN review_run.body
    ELSE sqlc.arg(detail)
  END,
  ended_at = sqlc.arg(ended_at)
WHERE status IN ('launching', 'running') AND batch_id != ''
  AND EXISTS (
    SELECT 1 FROM conversation_turns AS turn
    JOIN conversation_messages AS message ON message.turn_id = turn.id AND message.conversation_id = turn.conversation_id
    JOIN review ON review.id = turn.handled_by_review_id
    WHERE turn.id = sqlc.arg(turn_id)
      AND turn.state IN ('completed', 'recovered', 'failed', 'interrupted', 'cancelled')
      AND turn.handled_by_review_id = review_run.review_id
      AND turn.controller_generation != '' AND turn.controller_generation = review.controller_generation
      AND review.interface_mode = 'chat'
      AND message.role = 'user' AND message.origin = 'daemon'
      AND message.client_message_id = 'review-batch:' || review_run.batch_id
  );

-- name: ListUnsubmittedReviewTurnsBySession :many
-- Only the turn that failed the run; rows without ended_at were only failed by Chat.
SELECT review_run.id, review_run.pr_url, review_run.target_sha, review_run.harness, review_run.created_at, turn.id AS turn_id
FROM review_run
JOIN conversations ON conversations.review_id = review_run.review_id
JOIN conversation_messages AS message ON message.conversation_id = conversations.id
    AND message.client_message_id = 'review-batch:' || review_run.batch_id
    AND message.client_message_id != ''
JOIN conversation_turns AS turn ON turn.id = message.turn_id AND turn.conversation_id = message.conversation_id
WHERE review_run.session_id = sqlc.arg(session_id)
  AND review_run.status = 'failed' AND review_run.failure_reason = 'turn_ended_without_submit'
  AND review_run.batch_id != ''
  AND turn.handled_by_review_id = review_run.review_id
  AND turn.state IN ('completed', 'recovered', 'failed', 'interrupted', 'cancelled')
  AND message.role = 'user' AND message.origin = 'daemon'
  AND (review_run.body != '' OR review_run.ended_at IS NULL OR turn.completed_at = review_run.ended_at)
ORDER BY review_run.created_at DESC, review_run.id DESC;

-- name: ArchiveReviewsBySession :exec
UPDATE review SET is_archived = TRUE, reviewer_handle_id = '', reviewer_launch_id = '',
    controller_generation = '', reviewer_activity_state = 'exited', updated_at = ? WHERE session_id = ?;

-- name: SelectReviewNoticeChatDelivery :one
-- The Chat turn carrying one "review done" delivery attempt, found by the
-- attempt's client message id in the worker's conversation. A started turn
-- reached the agent even if it later failed or was interrupted.
SELECT conversation_turns.state, conversation_turns.error_message,
    CAST((conversation_turns.started_at IS NOT NULL OR conversation_turns.provider_turn_id != '') AS BOOLEAN) AS started
FROM conversations
JOIN conversation_messages ON conversation_messages.conversation_id = conversations.id
    AND conversation_messages.client_message_id = sqlc.arg(client_message_id)
JOIN conversation_turns ON conversation_turns.id = conversation_messages.turn_id
WHERE conversations.current_session_id = sqlc.arg(session_id)
LIMIT 1;
