-- name: InsertAutomation :exec
INSERT INTO automations (
    id, project_id, display_name, prompt, kind, harness, rrule_text,
    timezone, enabled, next_run_at, last_run_at, created_at, updated_at, model, mode, effort, template_id, use_case,
    trigger_kind, hook_key, hook_secret, hook_signature_header, hook_filters, hook_dedupe_key, continue_session, owner_id, owner_name
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetAutomation :one
SELECT id, project_id, display_name, prompt, kind, harness, rrule_text,
    timezone, enabled, next_run_at, last_run_at, created_at, updated_at, model, mode, effort, template_id, use_case,
    trigger_kind, hook_key, hook_secret, hook_signature_header, hook_filters, hook_dedupe_key, continue_session, owner_id, owner_name
FROM automations
WHERE id = ?;

-- name: ListAutomations :many
SELECT id, project_id, display_name, prompt, kind, harness, rrule_text,
    timezone, enabled, next_run_at, last_run_at, created_at, updated_at, model, mode, effort, template_id, use_case,
    trigger_kind, hook_key, hook_secret, hook_signature_header, hook_filters, hook_dedupe_key, continue_session, owner_id, owner_name
FROM automations
WHERE (sqlc.arg(project_id) = '' OR project_id = sqlc.arg(project_id))
  AND (sqlc.arg(enabled_filter) < 0 OR enabled = sqlc.arg(enabled_filter))
ORDER BY created_at, id
LIMIT sqlc.arg(page_limit) OFFSET sqlc.arg(page_offset);

-- name: GetAutomationByHookKey :one
SELECT id, project_id, display_name, prompt, kind, harness, rrule_text,
    timezone, enabled, next_run_at, last_run_at, created_at, updated_at, model, mode, effort, template_id, use_case,
    trigger_kind, hook_key, hook_secret, hook_signature_header, hook_filters, hook_dedupe_key, continue_session, owner_id, owner_name
FROM automations
WHERE hook_key = ?;

-- name: CountAutomations :one
SELECT COUNT(*)
FROM automations
WHERE (sqlc.arg(project_id) = '' OR project_id = sqlc.arg(project_id))
  AND (sqlc.arg(enabled_filter) < 0 OR enabled = sqlc.arg(enabled_filter));

-- name: UpdateAutomation :execrows
UPDATE automations
SET display_name = sqlc.arg(display_name), prompt = sqlc.arg(prompt), kind = sqlc.arg(kind), harness = sqlc.arg(harness), model = sqlc.arg(model), mode = sqlc.arg(mode), effort = sqlc.arg(effort), rrule_text = sqlc.arg(rrule_text),
    timezone = sqlc.arg(timezone), enabled = sqlc.arg(enabled), next_run_at = sqlc.arg(next_run_at), last_run_at = sqlc.arg(last_run_at), updated_at = sqlc.arg(updated_at), use_case = sqlc.arg(use_case),
    hook_secret = sqlc.arg(hook_secret), hook_signature_header = sqlc.arg(hook_signature_header), hook_filters = sqlc.arg(hook_filters), hook_dedupe_key = sqlc.arg(hook_dedupe_key), continue_session = sqlc.arg(continue_session),
    owner_id = CASE WHEN CAST(sqlc.arg(owner_id) AS TEXT) <> '' THEN sqlc.arg(owner_id) ELSE owner_id END,
    owner_name = CASE WHEN CAST(sqlc.arg(owner_id) AS TEXT) <> '' THEN sqlc.arg(owner_name) ELSE owner_name END
WHERE id = sqlc.arg(id);

-- name: DeleteAutomation :execrows
DELETE FROM automations WHERE id = ?;

-- name: AdvanceAutomationSchedule :execrows
UPDATE automations
SET last_run_at = ?, next_run_at = ?, updated_at = ?
WHERE id = ? AND enabled = 1 AND next_run_at = ?;

-- name: ListDueAutomations :many
SELECT id, project_id, display_name, prompt, kind, harness, rrule_text,
    timezone, enabled, next_run_at, last_run_at, created_at, updated_at, model, mode, effort, template_id, use_case,
    trigger_kind, hook_key, hook_secret, hook_signature_header, hook_filters, hook_dedupe_key, continue_session, owner_id, owner_name
FROM automations
WHERE enabled = 1 AND trigger_kind = 'schedule' AND next_run_at <= ?
  AND (project_id IS NULL OR project_id IN (SELECT id FROM projects WHERE archived_at IS NULL))
ORDER BY next_run_at, id
LIMIT ?;

-- name: InsertAutomationRun :execrows
INSERT INTO automation_runs (
    id, automation_id, scheduled_for, session_id, status, attempt_count,
    claimed_at, lease_expires_at, started_at, finished_at, error_message,
    created_at, updated_at, prompt, dedupe_key, manual
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (automation_id, scheduled_for) DO NOTHING;

-- name: CountPendingAutomationRuns :one
SELECT COUNT(*) FROM automation_runs WHERE automation_id = ? AND status IN ('pending', 'spawning');

-- name: AutomationRunDedupeExists :one
SELECT EXISTS (
    SELECT 1 FROM automation_runs
    WHERE automation_id = ? AND dedupe_key = ? AND created_at >= ? AND status != 'failed'
);

-- name: GetAutomationRun :one
SELECT id, automation_id, scheduled_for, session_id, status, attempt_count,
    claimed_at, lease_expires_at, started_at, finished_at, error_message,
    created_at, updated_at, prompt, dedupe_key, manual
FROM automation_runs
WHERE id = ?;

-- name: ListActiveAutomationRuns :many
SELECT id, automation_id, scheduled_for, session_id, status, attempt_count,
    claimed_at, lease_expires_at, started_at, finished_at, error_message,
    created_at, updated_at, prompt, dedupe_key, manual
FROM automation_runs
WHERE status IN ('spawning', 'running')
ORDER BY scheduled_for, id;

-- The oldest run of one automation that is waiting, starting or running.
-- name: GetOpenAutomationRun :one
SELECT id, automation_id, scheduled_for, session_id, status, attempt_count,
    claimed_at, lease_expires_at, started_at, finished_at, error_message,
    created_at, updated_at, prompt, dedupe_key, manual
FROM automation_runs
WHERE automation_id = ? AND status IN ('pending', 'spawning', 'running')
ORDER BY scheduled_for, id
LIMIT 1;

-- name: MarkAutomationRunManual :execrows
UPDATE automation_runs
SET manual = 1, updated_at = ?
WHERE automation_runs.id = ? AND automation_runs.status = 'pending' AND automation_runs.manual = 0
  AND NOT EXISTS (
      SELECT 1 FROM automation_runs o
      WHERE o.automation_id = automation_runs.automation_id AND o.id <> automation_runs.id
        AND o.status IN ('pending', 'spawning', 'running'));

-- name: GetLatestAutomationRunSessionID :one
SELECT session_id FROM automation_runs
WHERE automation_id = ? AND session_id IS NOT NULL
ORDER BY scheduled_for DESC, id DESC
LIMIT 1;

-- name: GetAutomationRunByOccurrence :one
SELECT id, automation_id, scheduled_for, session_id, status, attempt_count,
    claimed_at, lease_expires_at, started_at, finished_at, error_message,
    created_at, updated_at, prompt, dedupe_key, manual
FROM automation_runs
WHERE automation_id = ? AND scheduled_for = ?;

-- name: ListAutomationRuns :many
SELECT id, automation_id, scheduled_for, session_id, status, attempt_count,
    claimed_at, lease_expires_at, started_at, finished_at, error_message,
    created_at, updated_at, prompt, dedupe_key, manual
FROM automation_runs
WHERE automation_id = sqlc.arg(automation_id)
  AND (sqlc.arg(status_filter) = '' OR status = sqlc.arg(status_filter))
ORDER BY scheduled_for DESC, id DESC
LIMIT sqlc.arg(page_limit) OFFSET sqlc.arg(page_offset);

-- name: CountAutomationRuns :one
SELECT COUNT(*)
FROM automation_runs
WHERE automation_id = sqlc.arg(automation_id)
  AND (sqlc.arg(status_filter) = '' OR status = sqlc.arg(status_filter));

-- name: ListLatestAutomationRuns :many
SELECT r.id, r.automation_id, r.scheduled_for, r.session_id, r.status,
    r.attempt_count, r.claimed_at, r.lease_expires_at, r.started_at,
    r.finished_at, r.error_message, r.created_at, r.updated_at, r.prompt, r.dedupe_key, r.manual
FROM automation_runs r
WHERE r.automation_id IN (sqlc.slice('automation_ids'))
  AND r.id = (
      SELECT newest.id
      FROM automation_runs newest
      WHERE newest.automation_id = r.automation_id
      ORDER BY newest.scheduled_for DESC, newest.id DESC
      LIMIT 1
  )
ORDER BY r.automation_id;

-- name: GetNextClaimableAutomationRun :one
SELECT r.id, r.automation_id, r.scheduled_for, r.session_id, r.status,
    r.attempt_count, r.claimed_at, r.lease_expires_at, r.started_at,
    r.finished_at, r.error_message, r.created_at, r.updated_at, r.prompt, r.dedupe_key, r.manual
FROM automation_runs r
JOIN automations a ON a.id = r.automation_id
WHERE r.status = 'pending'
  AND (a.enabled = 1 OR r.manual = 1)
  AND NOT EXISTS (
      SELECT 1 FROM automation_runs active
      WHERE active.automation_id = r.automation_id
        AND (active.status = 'spawning' OR (active.status = 'running' AND a.trigger_kind <> 'call'))
  )
ORDER BY r.scheduled_for, r.id
LIMIT 1;

-- name: ClaimAutomationRun :execrows
UPDATE automation_runs
SET status = 'spawning', attempt_count = attempt_count + 1,
    claimed_at = ?, lease_expires_at = ?, error_message = NULL, updated_at = ?
WHERE automation_runs.id = ? AND automation_runs.status = 'pending'
  AND NOT EXISTS (
      SELECT 1 FROM automation_runs active
      WHERE active.automation_id = automation_runs.automation_id
        AND active.id <> automation_runs.id
        AND (active.status = 'spawning' OR (active.status = 'running' AND NOT EXISTS (
            SELECT 1 FROM automations c WHERE c.id = active.automation_id AND c.trigger_kind = 'call'
        )))
  );

-- name: MarkAutomationRunRunning :execrows
UPDATE automation_runs
SET status = 'running', session_id = ?, started_at = ?,
    lease_expires_at = NULL, error_message = NULL, updated_at = ?
WHERE id = ? AND status = 'spawning';

-- Before a running session is closed, record the failure its run takes when
-- that session ends. NULL means the run completes.
-- name: RecordAutomationRunOutcome :execrows
UPDATE automation_runs
SET error_message = ?, updated_at = ?
WHERE id = ? AND status = 'running';

-- name: CompleteAutomationRun :execrows
UPDATE automation_runs
SET status = 'completed', finished_at = ?, claimed_at = NULL,
    lease_expires_at = NULL, updated_at = ?
WHERE id = ? AND status = 'running' AND error_message IS NULL;

-- name: FailAutomationRun :execrows
UPDATE automation_runs
SET status = 'failed', finished_at = ?, claimed_at = NULL,
    lease_expires_at = NULL, error_message = ?, updated_at = ?
WHERE id = ? AND status IN ('pending', 'spawning', 'running');

-- name: FailPendingAutomationRuns :execrows
UPDATE automation_runs
SET status = 'failed', finished_at = ?, error_message = ?, updated_at = ?
WHERE automation_id = ? AND status = 'pending';

-- name: ReleaseAutomationRun :execrows
UPDATE automation_runs
SET status = 'pending', claimed_at = NULL, lease_expires_at = NULL,
    error_message = ?, updated_at = ?
WHERE id = ? AND status = 'spawning';

-- Preserve stale queued occurrences in history, without replaying obsolete work.
-- name: SupersedePendingAutomationRuns :exec
UPDATE automation_runs
SET status = 'failed', finished_at = sqlc.arg(now), updated_at = sqlc.arg(now),
    claimed_at = NULL, lease_expires_at = NULL,
    error_message = 'Superseded by a newer scheduled occurrence'
WHERE status = 'pending' AND manual = 0 AND scheduled_for <= sqlc.arg(now)
  AND automation_id IN (SELECT id FROM automations WHERE trigger_kind = 'schedule')
  AND EXISTS (
      SELECT 1 FROM automation_runs newer
      WHERE newer.automation_id = automation_runs.automation_id
        AND newer.manual = 0
        AND newer.scheduled_for > automation_runs.scheduled_for
        AND newer.scheduled_for <= sqlc.arg(now)
  );

-- Idle alone is not completion: a successful durable turn (Chat) or a settled
-- done report (TUI) is required, with no outstanding work or open PR. With
-- turn_only, a kept session's run completes when its own turn does; the run
-- that started the session owns its first turn. Retries follow retry_of_turn_id
-- to the latest attempt.
-- name: AutomationSessionReadyToComplete :one
WITH RECURSIVE retry_chain(id, conversation_id, state, depth) AS (
    SELECT base.id, base.conversation_id, base.state, 0
    FROM sessions s
    JOIN conversation_turns base ON base.id = COALESCE((
        SELECT mt.id FROM conversations c
        JOIN conversation_messages m ON m.conversation_id = c.id AND m.client_message_id = sqlc.arg(run_id)
        JOIN conversation_turns mt ON mt.id = m.turn_id
        WHERE (c.session_id = s.id OR c.current_session_id = s.id) AND mt.handled_by_session_id = s.id AND m.client_message_id <> ''
        LIMIT 1
    ), CASE WHEN CAST(sqlc.arg(turn_only) AS BOOLEAN) THEN (
        SELECT ft.id FROM conversation_turns ft
        JOIN conversations c ON c.id = ft.conversation_id
        WHERE ft.handled_by_session_id = s.id AND c.scope IN ('session', 'project')
          AND ft.rolled_back_at IS NULL AND ft.promoted_to_turn_id IS NULL
          AND ft.state <> 'cancelled'
          AND ft.branch_id = c.active_branch_id
        ORDER BY ft.requested_at, ft.rowid LIMIT 1
    ) ELSE (
        SELECT lt.id FROM conversation_turns lt
        JOIN conversations c ON c.id = lt.conversation_id
        WHERE lt.handled_by_session_id = s.id AND c.scope IN ('session', 'project')
          AND lt.rolled_back_at IS NULL AND lt.promoted_to_turn_id IS NULL
          AND lt.state NOT IN ('queued', 'cancelled')
          AND lt.branch_id = c.active_branch_id
        ORDER BY lt.requested_at DESC, lt.rowid DESC LIMIT 1
    ) END)
    WHERE s.id = sqlc.arg(session_id)
      AND s.session_mode = 'chat'
    UNION ALL
    SELECT rt.id, rt.conversation_id, rt.state, rc.depth + 1
    FROM retry_chain rc
    JOIN conversation_turns rt
      ON rt.conversation_id = rc.conversation_id
     AND rt.retry_of_turn_id = rc.id
    WHERE rt.rolled_back_at IS NULL
      AND rt.promoted_to_turn_id IS NULL
      AND rc.depth < 1000
)
SELECT EXISTS (
    SELECT 1 FROM sessions s
    WHERE s.id = sqlc.arg(session_id)
      AND s.is_terminated = 0 AND s.activity_state = 'idle'
      AND (CAST(sqlc.arg(turn_only) AS BOOLEAN) OR (NOT EXISTS (
          SELECT 1 FROM reports r
          WHERE r.id = (SELECT id FROM reports WHERE session_id = s.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
            AND r.state IN ('needs_input', 'stuck', 'blocked')
      )
      AND NOT EXISTS (SELECT 1 FROM pr WHERE session_id = s.id AND pr_state IN ('open', 'draft'))))
      AND NOT EXISTS (
          SELECT 1 FROM conversation_turns t
          JOIN conversations c ON c.id = t.conversation_id
          WHERE (t.handled_by_session_id = s.id OR c.session_id = s.id OR c.current_session_id = s.id)
            AND t.state IN ('queued', 'running')
      )
      AND NOT EXISTS (
          SELECT 1 FROM sessions child
          WHERE child.parent_session_id = s.id AND child.kind = 'subagent' AND child.is_terminated = 0
            AND NOT EXISTS (
                SELECT 1 FROM reports r
                WHERE r.session_id = child.id AND r.delivery_state NOT IN ('pending', 'claimed')
                  AND r.id IN ('subagent:start:' || child.id, 'subagent:' || (
                      SELECT m.turn_id FROM conversations c
                      JOIN conversation_messages m ON m.conversation_id = c.id
                      JOIN conversation_turns t ON t.id = m.turn_id
                      WHERE c.session_id = child.id
                        AND t.rolled_back_at IS NULL AND t.promoted_to_turn_id IS NULL AND t.state <> 'cancelled'
                      GROUP BY m.turn_id ORDER BY MIN(m.sequence) DESC LIMIT 1
                  ))
            )
      )
      AND (
          (s.session_mode = 'chat' AND (
              SELECT rc.state FROM retry_chain rc ORDER BY rc.depth DESC LIMIT 1
          ) = 'completed')
          OR (s.session_mode = 'tui' AND EXISTS (
              SELECT 1 FROM reports r
              WHERE r.id = (SELECT id FROM reports WHERE session_id = s.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
                AND r.state = 'done' AND r.settlement_deadline IS NOT NULL
                AND r.settlement_deadline <= sqlc.arg(now)
                AND r.created_at >= s.created_at
                AND (s.latest_user_prompt_at IS NULL OR r.created_at >= s.latest_user_prompt_at)
          ))
      )
);

-- Reads the run's latest retry attempt when it is a failed Chat turn on a live
-- idle or exited session.
-- name: GetAutomationSessionFailedTurn :one
WITH RECURSIVE retry_chain(id, conversation_id, state, error_message, depth) AS (
    SELECT base.id, base.conversation_id, base.state, base.error_message, 0
    FROM sessions s
    JOIN conversation_turns base ON base.id = COALESCE((
        SELECT mt.id FROM conversations c
        JOIN conversation_messages m ON m.conversation_id = c.id AND m.client_message_id = sqlc.arg(run_id)
        JOIN conversation_turns mt ON mt.id = m.turn_id
        WHERE (c.session_id = s.id OR c.current_session_id = s.id) AND mt.handled_by_session_id = s.id AND m.client_message_id <> ''
        LIMIT 1
    ), CASE WHEN CAST(sqlc.arg(turn_only) AS BOOLEAN) THEN (
        SELECT ft.id FROM conversation_turns ft
        JOIN conversations c ON c.id = ft.conversation_id
        WHERE ft.handled_by_session_id = s.id AND c.scope IN ('session', 'project')
          AND ft.rolled_back_at IS NULL AND ft.promoted_to_turn_id IS NULL
          AND ft.state <> 'cancelled'
          AND ft.branch_id = c.active_branch_id
        ORDER BY ft.requested_at, ft.rowid LIMIT 1
    ) ELSE (
        SELECT lt.id FROM conversation_turns lt
        JOIN conversations c ON c.id = lt.conversation_id
        WHERE lt.handled_by_session_id = s.id AND c.scope IN ('session', 'project')
          AND lt.rolled_back_at IS NULL AND lt.promoted_to_turn_id IS NULL
          AND lt.state NOT IN ('queued', 'cancelled')
          AND lt.branch_id = c.active_branch_id
        ORDER BY lt.requested_at DESC, lt.rowid DESC LIMIT 1
    ) END)
    WHERE s.id = sqlc.arg(session_id)
      AND s.is_terminated = 0
      AND s.activity_state IN ('idle', 'exited')
      AND s.session_mode = 'chat'
    UNION ALL
    SELECT rt.id, rt.conversation_id, rt.state, rt.error_message, rc.depth + 1
    FROM retry_chain rc
    JOIN conversation_turns rt
      ON rt.conversation_id = rc.conversation_id
     AND rt.retry_of_turn_id = rc.id
    WHERE rt.rolled_back_at IS NULL
      AND rt.promoted_to_turn_id IS NULL
      AND rc.depth < 1000
)
SELECT id, CAST(error_message AS TEXT) AS error_message
FROM retry_chain
WHERE depth = (SELECT MAX(depth) FROM retry_chain)
  AND state = 'failed'
LIMIT 1;

-- Atomically fails a running run when the exact failed turn read earlier is
-- still its latest failed Chat attempt and no retry, approval, question,
-- subagent, transition, auto-resume, or blocking report holds the session.
-- Open/draft PRs do not fence failing the run; queued turns held behind a
-- failed turn do not count as unfinished work.
-- name: FailAutomationRunIfSessionTurnFailed :execrows
UPDATE automation_runs
SET status = 'failed',
    finished_at = sqlc.arg(now),
    claimed_at = NULL,
    lease_expires_at = NULL,
    error_message = sqlc.arg(error_message),
    updated_at = sqlc.arg(now)
WHERE automation_runs.id = sqlc.arg(run_id)
  AND automation_runs.status = 'running'
  AND automation_runs.session_id = sqlc.arg(session_id)
  AND EXISTS (
      SELECT 1 FROM conversation_turns t
      JOIN sessions s ON s.id = sqlc.arg(session_id)
      JOIN conversations tc ON tc.id = t.conversation_id
      WHERE t.id = sqlc.arg(turn_id)
        AND (tc.session_id = s.id OR tc.current_session_id = s.id OR t.handled_by_session_id = s.id)
        AND tc.scope IN ('session', 'project')
        AND s.is_terminated = 0
        AND s.activity_state IN ('idle', 'exited')
        AND s.session_mode = 'chat'
        AND t.state = 'failed'
        AND t.rolled_back_at IS NULL
        AND t.promoted_to_turn_id IS NULL
        AND t.usage_limit_auto_resume = 0
        AND NOT EXISTS (
            SELECT 1 FROM conversation_turns next_retry
            WHERE next_retry.conversation_id = t.conversation_id
              AND next_retry.retry_of_turn_id = t.id
              AND next_retry.rolled_back_at IS NULL
              AND next_retry.promoted_to_turn_id IS NULL
        )
        AND (CAST(sqlc.arg(turn_only) AS BOOLEAN) OR (
            NOT EXISTS (
                SELECT 1 FROM conversation_turns newer
                WHERE newer.conversation_id = t.conversation_id
                  AND newer.handled_by_session_id = s.id
                  AND newer.rolled_back_at IS NULL
                  AND newer.promoted_to_turn_id IS NULL
                  AND newer.state NOT IN ('queued', 'cancelled')
                  AND newer.branch_id = tc.active_branch_id
                  AND (newer.requested_at > t.requested_at OR (newer.requested_at = t.requested_at AND newer.rowid > t.rowid))
            )
            AND NOT EXISTS (
                SELECT 1 FROM reports r
                WHERE r.id = (SELECT id FROM reports WHERE session_id = s.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
                  AND r.state IN ('needs_input', 'stuck', 'blocked')
            )
        ))
        AND NOT EXISTS (
            SELECT 1 FROM session_interface_transitions tr
            WHERE tr.session_id = s.id
              AND tr.phase NOT IN ('completed', 'failed', 'cancelled', 'recovery_required')
        )
        AND NOT EXISTS (
            SELECT 1 FROM conversation_turns active
            JOIN conversations c ON c.id = active.conversation_id
            WHERE (active.handled_by_session_id = s.id OR c.session_id = s.id OR c.current_session_id = s.id)
              AND active.state IN ('queued', 'running')
              AND NOT (
                  active.state = 'queued'
                  AND active.conversation_id = t.conversation_id
                  AND active.promotion_started_at IS NULL
                  AND active.rolled_back_at IS NULL
                  AND EXISTS (
                      SELECT 1 FROM conversation_turns settled
                      WHERE settled.id = (
                          SELECT latest.id FROM conversation_turns latest
                          WHERE latest.conversation_id = t.conversation_id
                            AND latest.promoted_to_turn_id IS NULL
                            AND latest.rolled_back_at IS NULL
                            AND latest.state NOT IN ('queued', 'cancelled')
                            AND latest.branch_id = c.active_branch_id
                          ORDER BY latest.requested_at DESC, latest.rowid DESC
                          LIMIT 1
                      )
                        AND settled.state = 'failed'
                        AND (
                            (
                                c.queue_held_turn_id IS NOT NULL
                                AND EXISTS (
                                    SELECT 1 FROM conversation_turns hold
                                    WHERE hold.id = c.queue_held_turn_id
                                      AND hold.rolled_back_at IS NULL
                                      AND hold.branch_id = c.active_branch_id
                                      AND (
                                          hold.usage_limit_auto_resume = 1
                                          OR hold.usage_limit_resets_at IS NULL
                                          OR hold.usage_limit_resets_at > sqlc.arg(now)
                                      )
                                )
                            )
                            OR (
                                c.queue_held_turn_id IS NULL
                                AND settled.completed_at IS NOT NULL
                                AND active.requested_at < settled.completed_at
                            )
                        )
                  )
              )
        )
        AND NOT EXISTS (
            SELECT 1 FROM conversation_activities a
            WHERE a.turn_id = t.id
              AND a.kind IN ('approval', 'user_input')
              AND a.status IN ('pending', 'running')
        )
        AND NOT EXISTS (
            SELECT 1 FROM sessions child
            WHERE child.parent_session_id = s.id AND child.kind = 'subagent' AND child.is_terminated = 0
              AND NOT EXISTS (
                  SELECT 1 FROM reports r
                  WHERE r.session_id = child.id AND r.delivery_state NOT IN ('pending', 'claimed')
                    AND r.id IN ('subagent:start:' || child.id, 'subagent:' || (
                        SELECT m.turn_id FROM conversations c
                        JOIN conversation_messages m ON m.conversation_id = c.id
                        JOIN conversation_turns ct ON ct.id = m.turn_id
                        WHERE c.session_id = child.id
                          AND ct.rolled_back_at IS NULL AND ct.promoted_to_turn_id IS NULL AND ct.state <> 'cancelled'
                        GROUP BY m.turn_id ORDER BY MIN(m.sequence) DESC LIMIT 1
                    ))
              )
        )
  );
