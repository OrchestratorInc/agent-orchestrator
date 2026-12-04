-- +goose Up
-- Which provider-reported background jobs already got the "looks stale" nudge,
-- so a daemon restart does not send it again. One row per job run: a job ID the
-- provider reuses for a later run (a different run_id) is a new job.
CREATE TABLE background_task_nudges (
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    task_id    TEXT NOT NULL,
    run_id     TEXT NOT NULL DEFAULT '',
    nudged_at  TEXT NOT NULL,
    PRIMARY KEY (session_id, task_id, run_id)
);

-- +goose Down
DROP TABLE IF EXISTS background_task_nudges;
