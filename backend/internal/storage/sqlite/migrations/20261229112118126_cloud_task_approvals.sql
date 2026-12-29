-- +goose Up
CREATE TABLE cloud_task_approvals (
    id         TEXT PRIMARY KEY,
    digest     TEXT      NOT NULL,
    request_id TEXT      NOT NULL,
    expires_at TIMESTAMP NOT NULL
);

-- +goose Down
DROP TABLE cloud_task_approvals;
