-- +goose Up
DROP TRIGGER IF EXISTS telemetry_lifetime_sessions_insert;
DROP TRIGGER IF EXISTS telemetry_lifetime_sessions_promote;
DROP TRIGGER IF EXISTS telemetry_lifetime_work_sessions_insert;
DROP TRIGGER IF EXISTS telemetry_lifetime_work_sessions_promote;
DELETE FROM telemetry_event;
DELETE FROM telemetry_lifetime_sessions;
DELETE FROM telemetry_lifetime_work_sessions;
DELETE FROM telemetry_session_state_rollup;
DELETE FROM session_telemetry;
DELETE FROM usage_message_summary;
DELETE FROM usage_pr_measurement;
DELETE FROM usage_browser_tool_counts;
DELETE FROM usage_project_identity;

-- +goose Down
SELECT 1;
