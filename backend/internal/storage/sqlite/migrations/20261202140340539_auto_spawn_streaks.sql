-- +goose Up
-- +goose StatementBegin
-- automation_id is '' for tracker intake; times are Unix milliseconds.
CREATE TABLE auto_spawn_streaks (
    project_id     TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    automation_id  TEXT NOT NULL,
    harness        TEXT NOT NULL,
    model          TEXT NOT NULL,
    effort         TEXT NOT NULL,
    kind           TEXT NOT NULL,
    settings       TEXT NOT NULL,
    error_code     TEXT NOT NULL,
    message        TEXT NOT NULL,
    failures       INTEGER NOT NULL CHECK (failures > 0),
    failed_at_ms   INTEGER NOT NULL,
    paused_at_ms   INTEGER,
    PRIMARY KEY (project_id, automation_id, harness, model, effort, kind)
);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE IF EXISTS auto_spawn_streaks;
-- +goose StatementEnd
