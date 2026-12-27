-- +goose Up
-- Whether the user started this worker themselves (New task, an imported chat, or
-- the CLI outside any session) rather than an orchestrator, issue intake or a schedule.
-- Orchestrator V2 saves such a worker's reports without delivering them.
ALTER TABLE sessions ADD COLUMN started_by_user INTEGER NOT NULL DEFAULT 0 CHECK (started_by_user IN (0, 1));

-- Uncertain sessions stay 0, so their reports are still delivered. A session moved here was also recorded as
-- created by 'user'; only requests from the app's own start routes have a 'v1:' hash.
UPDATE sessions SET started_by_user = 1
WHERE kind = 'worker' AND parent_session_id IS NULL AND automation_run_id IS NULL
  AND (import_source <> '' OR (client_request_hash LIKE 'v1:%'
    AND id IN (SELECT session_id FROM session_telemetry WHERE created_by = 'user')));

-- +goose Down
ALTER TABLE sessions DROP COLUMN started_by_user;
