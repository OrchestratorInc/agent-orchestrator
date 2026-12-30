-- Subscription and API key accounts AO launches Claude Code and Codex with.

-- name: ListAgentAccounts :many
SELECT * FROM agent_accounts ORDER BY provider, created_at, id;

-- name: CreateAgentAccount :exec
INSERT INTO agent_accounts (id, provider, home, email, plan, kind, name, key_hint, color, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: UpdateAgentAccountIdentity :execrows
UPDATE agent_accounts SET name = ?, color = ? WHERE id = ?;

-- The "This computer" accounts have no agent_accounts row; their name and
-- color live here, keyed by account id.
-- name: ListDeviceAgentAccountIdentities :many
SELECT * FROM device_agent_account_identities ORDER BY account_id;

-- name: SetDeviceAgentAccountIdentity :exec
INSERT INTO device_agent_account_identities (account_id, name, color) VALUES (?, ?, ?)
ON CONFLICT (account_id) DO UPDATE SET name = excluded.name, color = excluded.color;

-- name: UpdateAgentAccountKeyHint :execrows
UPDATE agent_accounts SET key_hint = ? WHERE id = ? AND kind = 'api_key';

-- name: DeleteAgentAccount :exec
DELETE FROM agent_accounts WHERE id = ?;

-- name: DeleteAgentAccountDefaultFor :exec
DELETE FROM agent_account_defaults WHERE account_id = ?;

-- name: GetAgentAccountDefault :one
SELECT account_id FROM agent_account_defaults WHERE provider = ?;

-- name: SetAgentAccountDefault :exec
INSERT INTO agent_account_defaults (provider, account_id) VALUES (?, ?)
ON CONFLICT (provider) DO UPDATE SET account_id = excluded.account_id;

-- name: BindSessionAgentAccount :exec
INSERT INTO session_agent_accounts (session_id, provider, account_id, bound_at)
VALUES (?, ?, ?, ?)
ON CONFLICT (session_id, provider, bound_at) DO UPDATE SET account_id = excluded.account_id;

-- name: GetSessionAgentAccount :one
SELECT account_id FROM session_agent_accounts
WHERE session_id = ? AND provider = ?
ORDER BY bound_at DESC
LIMIT 1;

-- name: RunningAgentAccounts :many
SELECT DISTINCT CAST(COALESCE(
    (SELECT a.account_id FROM session_agent_accounts a
     WHERE a.session_id = s.id AND a.provider = sqlc.arg(provider)
     ORDER BY a.bound_at DESC LIMIT 1),
    (SELECT account_id FROM agent_account_defaults WHERE provider = sqlc.arg(provider)),
    sqlc.arg(device_id)
) AS TEXT) AS account_id
FROM sessions s
WHERE s.harness = sqlc.arg(harness) AND s.is_terminated = 0 AND s.is_task_preparation = 0
  AND s.hibernated_at IS NULL AND s.activity_state <> 'exited';

-- Only a known source-time binding can prove that a turn used another account.
-- harness and provider are one account provider and the harness it signs in;
-- the store asks once per provider, so the mapping lives only in Go.
-- name: SessionAgentAccountChangedSince :one
SELECT EXISTS (
    SELECT 1 FROM sessions s
    JOIN session_agent_accounts source ON source.session_id = s.id
      AND source.provider = sqlc.arg(provider)
    WHERE s.id = sqlc.arg(session_id) AND s.harness = sqlc.arg(harness)
      AND source.bound_at = (
          SELECT MAX(a.bound_at) FROM session_agent_accounts a
          WHERE a.session_id = s.id AND a.provider = source.provider
            AND a.bound_at <= sqlc.arg(requested_at)
      )
      AND source.account_id <> (
          SELECT a.account_id FROM session_agent_accounts a
          WHERE a.session_id = s.id AND a.provider = source.provider
          ORDER BY a.bound_at DESC LIMIT 1
      )
);

-- Account changes invalidate only this session's active provider's pending work.
-- name: CancelSessionTurnAutoResume :exec
UPDATE conversation_turns
SET usage_limit_auto_resume = 0, usage_limit_resume_error = '', usage_limit_requires_verification = 0
WHERE handled_by_session_id = sqlc.arg(session_id) AND usage_limit_auto_resume = 1
  AND EXISTS (
      SELECT 1 FROM sessions s WHERE s.id = conversation_turns.handled_by_session_id
        AND s.harness = sqlc.arg(harness)
  );

-- Each usage event counts for the account its session used when the event
-- happened; an event older than the session's first binding counts for that
-- first account. Days are UTC calendar days. It reads one provider's usage:
-- the events of the harness it signs in (the store asks once per provider).
-- name: AgentAccountUsageSince :many
SELECT
    CAST(COALESCE(
        (SELECT a.account_id FROM session_agent_accounts a
         WHERE a.session_id = b.session_id
           AND a.provider = sqlc.arg(provider)
           AND a.bound_at <= e.created_at
         ORDER BY a.bound_at DESC LIMIT 1),
        (SELECT a.account_id FROM session_agent_accounts a
         WHERE a.session_id = b.session_id
           AND a.provider = sqlc.arg(provider)
         ORDER BY a.bound_at ASC LIMIT 1),
        'device-' || CAST(sqlc.arg(provider) AS TEXT)
    ) AS TEXT) AS account_id,
    CAST(substr(e.created_at, 1, 10) AS TEXT) AS day,
    e.model_id,
    CAST(COALESCE(SUM(e.input_tokens), 0) AS INTEGER) AS input_tokens,
    CAST(COALESCE(SUM(e.cached_input_tokens), 0) AS INTEGER) AS cached_input_tokens,
    CAST(COALESCE(SUM(e.output_tokens), 0) AS INTEGER) AS output_tokens,
    CAST(COALESCE(SUM(e.estimated_cost_nanos), 0) AS INTEGER) AS estimated_cost_nanos
FROM model_usage_events e
JOIN usage_bindings b ON b.id = e.binding_id
WHERE e.created_at >= sqlc.arg(since)
  AND b.harness = sqlc.arg(harness)
GROUP BY 1, 2, 3
ORDER BY 2, 1, 3;

-- AgentAccountUsageSince limited to one session's events, which the session
-- delete folds into deleted_session_account_usage before they cascade away.
-- Keep the two in step. The plain session_id equality lets the delete, which
-- holds the writer, reach the events through the usage_bindings session index
-- instead of reading every usage event.
-- name: SessionAgentAccountUsageSince :many
SELECT
    CAST(COALESCE(
        (SELECT a.account_id FROM session_agent_accounts a
         WHERE a.session_id = b.session_id
           AND a.provider = sqlc.arg(provider)
           AND a.bound_at <= e.created_at
         ORDER BY a.bound_at DESC LIMIT 1),
        (SELECT a.account_id FROM session_agent_accounts a
         WHERE a.session_id = b.session_id
           AND a.provider = sqlc.arg(provider)
         ORDER BY a.bound_at ASC LIMIT 1),
        'device-' || CAST(sqlc.arg(provider) AS TEXT)
    ) AS TEXT) AS account_id,
    CAST(substr(e.created_at, 1, 10) AS TEXT) AS day,
    e.model_id,
    CAST(COALESCE(SUM(e.input_tokens), 0) AS INTEGER) AS input_tokens,
    CAST(COALESCE(SUM(e.cached_input_tokens), 0) AS INTEGER) AS cached_input_tokens,
    CAST(COALESCE(SUM(e.output_tokens), 0) AS INTEGER) AS output_tokens,
    CAST(COALESCE(SUM(e.estimated_cost_nanos), 0) AS INTEGER) AS estimated_cost_nanos
FROM model_usage_events e
JOIN usage_bindings b ON b.id = e.binding_id
WHERE b.session_id = sqlc.arg(session_id)
  AND e.created_at >= sqlc.arg(since)
  AND b.harness = sqlc.arg(harness)
GROUP BY 1, 2, 3
ORDER BY 2, 1, 3;

-- name: DeletedSessionAccountUsageSince :many
SELECT account_id, day, model_id, input_tokens, cached_input_tokens, output_tokens, estimated_cost_nanos
FROM deleted_session_account_usage
WHERE day >= CAST(sqlc.arg(since_day) AS TEXT)
ORDER BY day, account_id, model_id;

-- name: AddDeletedSessionAccountUsage :exec
INSERT INTO deleted_session_account_usage (
    account_id, day, model_id, input_tokens, cached_input_tokens, output_tokens, estimated_cost_nanos
) VALUES (
    sqlc.arg(account_id), sqlc.arg(day), sqlc.arg(model_id), sqlc.arg(input_tokens),
    sqlc.arg(cached_input_tokens), sqlc.arg(output_tokens), sqlc.arg(estimated_cost_nanos)
)
ON CONFLICT (account_id, day, model_id) DO UPDATE SET
    input_tokens = input_tokens + excluded.input_tokens,
    cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
    output_tokens = output_tokens + excluded.output_tokens,
    estimated_cost_nanos = estimated_cost_nanos + excluded.estimated_cost_nanos;

-- name: RecordRetiredClaudeLogin :exec
INSERT OR IGNORE INTO retired_claude_logins (account_id) VALUES (?);

-- name: StartClaudeLoginMigration :exec
UPDATE retired_claude_logins SET first_version = ? WHERE first_version = '';

-- name: RetiredClaudeLogins :many
SELECT DISTINCT account_id, first_version FROM retired_claude_logins;

-- name: FinishClaudeLoginMigration :exec
DELETE FROM retired_claude_logins WHERE account_id = ?;

-- name: SessionUsedRetiredClaudeLogin :one
SELECT EXISTS (
    SELECT 1 FROM retired_claude_logins r
    JOIN sessions s ON s.id = ?
    JOIN projects p ON p.id = s.project_id
    WHERE r.account_id = ? AND (r.project_id = '' OR r.project_id = s.project_id)
      AND NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(p.config) THEN p.config END, '$.env')
          WHERE upper(key) IN ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY') AND value <> '')
);

-- name: ClaudeProjectNotices :many
SELECT project_id, first_version FROM claude_project_notices ORDER BY project_id;

-- name: StartClaudeProjectNotices :exec
UPDATE claude_project_notices SET first_version = ? WHERE first_version = '';

-- name: AcknowledgeClaudeProjectNotices :exec
DELETE FROM claude_project_notices;

-- name: ClearClaudeProjectCredentials :exec
UPDATE projects SET config = json_set(config, '$.env', json((
    SELECT json_group_object(key, value) FROM json_each(config, '$.env')
    WHERE upper(key) <> 'CLAUDE_CODE_OAUTH_TOKEN'
)))
WHERE id IN (SELECT project_id FROM claude_project_notices) AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(config) THEN config END, '$.env')
              WHERE upper(key) = 'CLAUDE_CODE_OAUTH_TOKEN');

-- name: ClearClaudeRepoCredentials :exec
UPDATE workspace_repos SET setup = json_set(setup, '$.env', json((
    SELECT json_group_object(key, value) FROM json_each(setup, '$.env')
    WHERE upper(key) <> 'CLAUDE_CODE_OAUTH_TOKEN'
)))
WHERE project_id IN (SELECT project_id FROM claude_project_notices) AND EXISTS (SELECT 1 FROM json_each(setup, '$.env') WHERE upper(key) = 'CLAUDE_CODE_OAUTH_TOKEN');
