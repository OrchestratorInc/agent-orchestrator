-- +goose Up
-- +goose StatementBegin
ALTER TABLE reports ADD COLUMN filter_decision TEXT CHECK (filter_decision IS NULL OR filter_decision IN ('wake', 'ride_along', 'hold'));
ALTER TABLE reports ADD COLUMN filter_reason TEXT;

CREATE TABLE orchestrator_follow_ups (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'event_watch', 'worker_reminder')),
    target_session_id TEXT NOT NULL DEFAULT '',
    due_at TIMESTAMP,
    match_state TEXT NOT NULL DEFAULT '' CHECK (match_state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done', 'any')),
    instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0 AND length(instruction) <= 1000),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fired', 'canceled')),
    created_by_session_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    fired_report_id TEXT NOT NULL DEFAULT '',
    CHECK (kind <> 'timer' OR (due_at IS NOT NULL AND match_state = '')),
    CHECK (kind <> 'event_watch' OR (due_at IS NULL AND match_state <> '' AND target_session_id <> '')),
    CHECK ((status = 'open') = (closed_at IS NULL))
);

CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP INDEX idx_orchestrator_follow_ups_project;
DROP INDEX idx_orchestrator_follow_ups_open;
DROP TABLE orchestrator_follow_ups;
ALTER TABLE reports DROP COLUMN filter_reason;
ALTER TABLE reports DROP COLUMN filter_decision;
-- +goose StatementEnd
