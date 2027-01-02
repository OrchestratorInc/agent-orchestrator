-- Daemon-owned user preferences. One row, seeded by migration 0042, so a read
-- never has to handle absence.

-- name: GetAppSettings :one
SELECT * FROM app_settings WHERE id = 1;

-- name: SetDefaultSessionMode :exec
UPDATE app_settings SET default_session_mode = ?, updated_at = ? WHERE id = 1;

-- name: SetVersionRefresh :exec
UPDATE app_settings SET version_refresh = ?, updated_at = ? WHERE id = 1;

-- name: SetComputerUse :exec
UPDATE app_settings SET computer_use = ?, updated_at = ? WHERE id = 1;

-- name: SetClaudeInChrome :exec
UPDATE app_settings SET claude_in_chrome = ?, updated_at = ? WHERE id = 1;

-- name: SetCommitAttribution :exec
UPDATE app_settings SET commit_attribution = ?, updated_at = ? WHERE id = 1;

-- name: SetMoreArtifacts :exec
UPDATE app_settings SET more_artifacts = ?, updated_at = ? WHERE id = 1;

-- name: SetTestSuite :exec
UPDATE app_settings SET test_suite = ?, updated_at = ? WHERE id = 1;

-- name: SetSkillSharing :exec
UPDATE app_settings SET skill_sharing = ?, updated_at = ? WHERE id = 1;

-- name: SetBrowserScripts :exec
UPDATE app_settings SET browser_scripts = ?, updated_at = ? WHERE id = 1;

-- name: SetBackgroundCI :exec
UPDATE app_settings SET background_ci = ?, updated_at = ? WHERE id = 1;

-- name: SetCanvas :exec
UPDATE app_settings SET canvas = ?, updated_at = ? WHERE id = 1;

-- name: SetLimitHistory :exec
UPDATE app_settings SET limit_history = ?, updated_at = ? WHERE id = 1;

-- name: GetLimitHistory :one
SELECT limit_history FROM app_settings WHERE id = 1;

-- name: SetSessionRetentionDays :exec
UPDATE app_settings SET session_retention_days = ?, updated_at = ? WHERE id = 1;

-- name: SetHarnessDefault :exec
UPDATE app_settings
SET harness_defaults = json_set(harness_defaults, sqlc.arg(harness_path), json(sqlc.arg(config))),
    updated_at = sqlc.arg(updated_at)
WHERE id = 1;

-- name: ResetHarnessDefault :exec
UPDATE app_settings
SET harness_defaults = json_remove(harness_defaults, sqlc.arg(harness_path)),
    updated_at = sqlc.arg(updated_at)
WHERE id = 1;

-- name: SetAccountHandoff :exec
UPDATE app_settings SET account_handoff = ?, updated_at = ? WHERE id = 1;

-- name: SetOrchestratorMode :exec
UPDATE app_settings SET orchestrator_mode = ?, updated_at = ? WHERE id = 1;

-- name: SetArchiveOnMerge :exec
UPDATE app_settings SET archive_on_merge = ?, updated_at = ? WHERE id = 1;

-- name: SetStandaloneDefault :exec
UPDATE app_settings SET standalone_default = ?, updated_at = ? WHERE id = 1;

-- name: SetNotificationsRevamp :exec
UPDATE app_settings SET notifications_revamp = ?, updated_at = ? WHERE id = 1;

-- name: SetNewAgentsHost :exec
UPDATE app_settings SET new_agents_host = ?, updated_at = ? WHERE id = 1;

-- name: SetOrchestratorNotifications :exec
UPDATE app_settings
SET orchestrator_needs_you_notifications = ?, orchestrator_routine_notifications = ?, updated_at = ?
WHERE id = 1;
