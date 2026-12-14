-- +goose Up
-- +goose StatementBegin
ALTER TABLE reports ADD COLUMN follow_up_id TEXT NOT NULL DEFAULT '';

CREATE TABLE orchestrator_follow_ups_new (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'event_watch', 'worker_reminder')),
    target_session_id TEXT NOT NULL DEFAULT '',
    due_at TIMESTAMP,
    match_state TEXT NOT NULL DEFAULT '' CHECK (match_state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done', 'any')),
    instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0 AND length(instruction) <= 1000),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fired', 'canceled', 'timed_out')),
    created_by_session_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    fired_report_id TEXT NOT NULL DEFAULT '',
    CHECK (kind <> 'timer' OR (due_at IS NOT NULL AND match_state = '')),
    CHECK (kind <> 'event_watch' OR (match_state <> '' AND target_session_id <> '')),
    CHECK ((status = 'open') = (closed_at IS NULL))
);
INSERT INTO orchestrator_follow_ups_new
SELECT id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
       created_by_session_id, created_at, closed_at, fired_report_id
FROM orchestrator_follow_ups;
DROP TABLE orchestrator_follow_ups;
ALTER TABLE orchestrator_follow_ups_new RENAME TO orchestrator_follow_ups;
CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE TABLE orchestrator_follow_ups_old (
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
INSERT INTO orchestrator_follow_ups_old
SELECT id, project_id, kind, target_session_id,
       CASE WHEN kind = 'event_watch' THEN NULL ELSE due_at END,
       match_state, instruction,
       CASE WHEN status = 'timed_out' THEN 'canceled' ELSE status END,
       created_by_session_id, created_at, closed_at, fired_report_id
FROM orchestrator_follow_ups;
DROP TABLE orchestrator_follow_ups;
ALTER TABLE orchestrator_follow_ups_old RENAME TO orchestrator_follow_ups;
CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);
ALTER TABLE reports DROP COLUMN follow_up_id;
-- +goose StatementEnd
