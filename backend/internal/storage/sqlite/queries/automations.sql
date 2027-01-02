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
  -- Keep the claimed occurrence visible. Catch up on the usual schedule after sign-in.
  AND NOT EXISTS (
      SELECT 1 FROM automation_runs r JOIN automation_run_logins l ON l.run_id = r.id
      WHERE r.automation_id = automations.id AND r.status = 'pending' AND l.waiting_since IS NOT NULL
  )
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
   OR (status = 'pending' AND id IN (SELECT run_id FROM automation_run_logins WHERE waiting_since IS NOT NULL))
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
  AND NOT EXISTS (
      SELECT 1 FROM automation_run_logins l JOIN automation_runs held ON held.id = l.run_id
      WHERE held.automation_id = r.automation_id AND held.status = 'pending' AND l.waiting_since IS NOT NULL
        AND (held.id = r.id OR a.trigger_kind = 'schedule')
  )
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
  AND NOT EXISTS (SELECT 1 FROM automation_run_logins l WHERE l.run_id = automation_runs.id)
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
-- that started the session owns its first turn.
-- name: AutomationSessionReadyToComplete :one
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
          WHERE child.parent_session_id = s.id AND child.kind = 'subagent' AND child.is_terminated = 0 AND child.started_by_user = 0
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
          (s.session_mode = 'chat' AND COALESCE((
              SELECT t.state FROM conversations c
              JOIN conversation_messages m ON m.conversation_id = c.id AND m.client_message_id = sqlc.arg(run_id)
              JOIN conversation_turns t ON t.id = m.turn_id
              WHERE (c.session_id = s.id OR c.current_session_id = s.id) AND t.handled_by_session_id = s.id AND m.client_message_id <> ''
              LIMIT 1
          ), CASE WHEN CAST(sqlc.arg(turn_only) AS BOOLEAN) THEN (
              SELECT t.state FROM conversation_turns t
              JOIN conversations c ON c.id = t.conversation_id
              WHERE t.handled_by_session_id = s.id AND c.scope IN ('session', 'project')
                AND t.rolled_back_at IS NULL AND t.promoted_to_turn_id IS NULL
                AND t.branch_id = c.active_branch_id
              ORDER BY t.requested_at, t.rowid LIMIT 1
          ) ELSE (
              SELECT t.state FROM conversation_turns t
              JOIN conversations c ON c.id = t.conversation_id
              WHERE t.handled_by_session_id = s.id AND c.scope IN ('session', 'project')
                AND t.rolled_back_at IS NULL AND t.promoted_to_turn_id IS NULL
                AND t.branch_id = c.active_branch_id
              ORDER BY t.requested_at DESC, t.rowid DESC LIMIT 1
          ) END) = 'completed')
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

-- name: WaitForAutomationLogin :exec
INSERT INTO automation_run_logins (run_id, account_id, waiting_since)
VALUES (?, ?, ?)
ON CONFLICT(run_id) DO UPDATE SET account_id = excluded.account_id, waiting_since = excluded.waiting_since;

-- name: ClearAutomationLoginMessage :exec
UPDATE automation_runs SET error_message = NULL
WHERE status = 'pending' AND id IN (
    SELECT run_id FROM automation_run_logins WHERE account_id = ? AND waiting_since < ?
);

-- name: ConfirmAutomationLogin :exec
UPDATE automation_run_logins SET waiting_since = NULL
WHERE account_id = ? AND waiting_since < ?;

-- name: AutomationLoginAccount :one
SELECT account_id FROM automation_run_logins WHERE run_id = ?;

-- name: WaitingAutomationAccounts :many
SELECT DISTINCT l.account_id FROM automation_run_logins l JOIN automation_runs r ON r.id = l.run_id
WHERE l.waiting_since IS NOT NULL AND r.status = 'pending';

-- name: DetachIncompleteAutomationLaunch :exec
UPDATE sessions SET automation_run_id = NULL
WHERE automation_run_id = ? AND is_terminated = 1 AND automation_launch_completed = 0;

-- name: CancelRemovedAccountRuns :exec
UPDATE automation_runs
SET status = 'failed', finished_at = sqlc.arg(now), updated_at = sqlc.arg(now),
    error_message = 'The account for this run was removed'
WHERE status = 'pending' AND id IN (
    SELECT run_id FROM automation_run_logins WHERE account_id = sqlc.arg(account_id)
);

-- name: AutomationAccountExists :one
SELECT EXISTS (SELECT 1 FROM agent_accounts WHERE id = ?);
