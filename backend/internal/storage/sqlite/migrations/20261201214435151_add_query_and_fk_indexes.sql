-- +goose Up
-- Indexes for API query hot paths, date-range usage reports, and project FK checks.

-- Usage report & agent account usage time-window lookups (avoid full scans on model_usage_events).
CREATE INDEX idx_model_usage_events_created_at
    ON model_usage_events (created_at)
    WHERE created_at IS NOT NULL;

CREATE INDEX idx_deleted_session_account_usage_day
    ON deleted_session_account_usage (day, account_id, model_id);

-- PR state filtering, number lookup, and PR-URL joins/updates.
CREATE INDEX idx_pr_state_session
    ON pr (pr_state, session_id, state_changed_at, updated_at);

CREATE INDEX idx_pr_number
    ON pr (number, pr_state, updated_at DESC);

CREATE INDEX idx_review_run_pr_url
    ON review_run (pr_url);

CREATE INDEX idx_review_run_session_created
    ON review_run (session_id, created_at DESC);
-- Superseded by idx_review_run_session_created, whose leading column is session_id.
DROP INDEX IF EXISTS idx_review_run_session;

CREATE INDEX idx_review_pr_url
    ON review (pr_url);

-- Foreign-key child indexes for projects (prevent full table scans on project upsert/delete).
CREATE INDEX idx_notifications_project
    ON notifications (project_id);

CREATE INDEX idx_notifications_pr_url
    ON notifications (pr_url);

CREATE INDEX idx_review_project
    ON review (project_id);

CREATE INDEX idx_shell_terminals_project
    ON shell_terminals (project_id);

CREATE INDEX idx_usage_pr_measurement_project
    ON usage_pr_measurement (project_id);

CREATE INDEX idx_conversations_project
    ON conversations (project_id);

-- Session browse ordering, live-session checks, and project path/archive lookups.
CREATE INDEX idx_sessions_created_at
    ON sessions (created_at DESC, id);

CREATE INDEX idx_sessions_live_state
    ON sessions (activity_state, harness, session_mode)
    WHERE is_terminated = 0;

CREATE INDEX idx_projects_path
    ON projects (path)
    WHERE archived_at IS NULL;

CREATE INDEX idx_projects_archived_at
    ON projects (archived_at, id);

CREATE INDEX idx_conversation_turns_active_state
    ON conversation_turns (state, conversation_id, handled_by_session_id)
    WHERE state IN ('queued', 'running');

-- Background usage polling, shell terminal restore, and attachment lease expiry/pruning.
CREATE INDEX idx_usage_bindings_state
    ON usage_bindings (state, harness, session_id);

CREATE INDEX idx_shell_terminals_persistent
    ON shell_terminals (created_at)
    WHERE transient = 0;

CREATE INDEX idx_chat_attachment_leases_unreleased
    ON chat_attachment_leases (renewed_at_ms, session_id)
    WHERE released_at_ms IS NULL;

CREATE INDEX idx_chat_attachment_leases_reclaimed
    ON chat_attachment_leases (reclaimed_at_ms)
    WHERE reclaimed_at_ms IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS idx_chat_attachment_leases_reclaimed;
DROP INDEX IF EXISTS idx_chat_attachment_leases_unreleased;
DROP INDEX IF EXISTS idx_shell_terminals_persistent;
DROP INDEX IF EXISTS idx_usage_bindings_state;
DROP INDEX IF EXISTS idx_conversation_turns_active_state;
DROP INDEX IF EXISTS idx_projects_archived_at;
DROP INDEX IF EXISTS idx_projects_path;
DROP INDEX IF EXISTS idx_sessions_live_state;
DROP INDEX IF EXISTS idx_sessions_created_at;
DROP INDEX IF EXISTS idx_conversations_project;
DROP INDEX IF EXISTS idx_usage_pr_measurement_project;
DROP INDEX IF EXISTS idx_shell_terminals_project;
DROP INDEX IF EXISTS idx_review_project;
DROP INDEX IF EXISTS idx_notifications_pr_url;
DROP INDEX IF EXISTS idx_notifications_project;
DROP INDEX IF EXISTS idx_review_pr_url;
DROP INDEX IF EXISTS idx_review_run_session_created;
CREATE INDEX IF NOT EXISTS idx_review_run_session
    ON review_run (session_id);
DROP INDEX IF EXISTS idx_review_run_pr_url;
DROP INDEX IF EXISTS idx_pr_number;
DROP INDEX IF EXISTS idx_pr_state_session;
DROP INDEX IF EXISTS idx_deleted_session_account_usage_day;
DROP INDEX IF EXISTS idx_model_usage_events_created_at;
