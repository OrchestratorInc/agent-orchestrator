-- +goose Up
-- +goose StatementBegin
CREATE TABLE orchestrator_routine_runs (
    routine_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    last_run_at TIMESTAMP,
    last_fingerprint TEXT NOT NULL DEFAULT '',
    last_result TEXT NOT NULL CHECK (last_result IN ('woke', 'skipped_unchanged', 'held_paused', 'failed')),
    worker_session_id TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMP NOT NULL
);

CREATE INDEX idx_orchestrator_routine_runs_project
    ON orchestrator_routine_runs(project_id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP INDEX idx_orchestrator_routine_runs_project;
DROP TABLE orchestrator_routine_runs;
-- +goose StatementEnd
