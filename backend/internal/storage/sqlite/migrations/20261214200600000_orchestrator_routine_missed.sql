-- +goose Up
-- +goose StatementBegin
CREATE TABLE orchestrator_routine_runs_new (
    routine_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    last_run_at TIMESTAMP,
    last_fingerprint TEXT NOT NULL DEFAULT '',
    last_result TEXT NOT NULL CHECK (last_result IN ('woke', 'skipped_unchanged', 'held_paused', 'failed', 'missed')),
    worker_session_id TEXT NOT NULL DEFAULT '',
    missed_count INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL
);
INSERT INTO orchestrator_routine_runs_new (routine_id, project_id, last_run_at, last_fingerprint, last_result, worker_session_id, updated_at)
SELECT routine_id, project_id, last_run_at, last_fingerprint, last_result, worker_session_id, updated_at FROM orchestrator_routine_runs;
DROP INDEX idx_orchestrator_routine_runs_project;
DROP TABLE orchestrator_routine_runs;
ALTER TABLE orchestrator_routine_runs_new RENAME TO orchestrator_routine_runs;
CREATE INDEX idx_orchestrator_routine_runs_project
    ON orchestrator_routine_runs(project_id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE TABLE orchestrator_routine_runs_old (
    routine_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    last_run_at TIMESTAMP,
    last_fingerprint TEXT NOT NULL DEFAULT '',
    last_result TEXT NOT NULL CHECK (last_result IN ('woke', 'skipped_unchanged', 'held_paused', 'failed')),
    worker_session_id TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMP NOT NULL
);
INSERT INTO orchestrator_routine_runs_old (routine_id, project_id, last_run_at, last_fingerprint, last_result, worker_session_id, updated_at)
SELECT routine_id, project_id, last_run_at, last_fingerprint,
       CASE WHEN last_result = 'missed' THEN 'skipped_unchanged' ELSE last_result END, worker_session_id, updated_at
FROM orchestrator_routine_runs;
DROP INDEX idx_orchestrator_routine_runs_project;
DROP TABLE orchestrator_routine_runs;
ALTER TABLE orchestrator_routine_runs_old RENAME TO orchestrator_routine_runs;
CREATE INDEX idx_orchestrator_routine_runs_project
    ON orchestrator_routine_runs(project_id);
-- +goose StatementEnd
