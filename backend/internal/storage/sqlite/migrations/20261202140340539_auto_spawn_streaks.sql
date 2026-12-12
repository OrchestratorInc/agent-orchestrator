-- +goose Up
-- +goose StatementBegin
-- Consecutive failed automatic starts (tracker intake, schedules) per launch
-- configuration, so a pause and the streak that leads to it survive a daemon
-- restart. The session service keeps the same state in memory and writes it
-- through here; it reads this table once, on its first automatic start or
-- project list after the daemon starts.
--
-- automation_id is '' for tracker intake. settings fingerprints the project's
-- agent settings when the streak began; a row whose fingerprint no longer
-- matches is dropped on read. paused_at_ms is NULL until the streak pauses
-- automatic starts. Times are Unix milliseconds.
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
