-- +goose Up
CREATE TABLE cloud_session_access (
    cloud_session_id TEXT PRIMARY KEY,
    name             TEXT      NOT NULL DEFAULT '',
    project_name     TEXT      NOT NULL DEFAULT '',
    request          TEXT      NOT NULL DEFAULT '',
    outside_feedback TEXT      NOT NULL DEFAULT '',
    asked_again      BOOLEAN   NOT NULL DEFAULT FALSE,
    state            TEXT      NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'allowed', 'denied')),
    asked_at         TIMESTAMP NOT NULL
);

-- +goose Down
DROP TABLE cloud_session_access;
