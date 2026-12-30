-- +goose Up
CREATE TABLE automation_run_logins (
    run_id TEXT PRIMARY KEY REFERENCES automation_runs (id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    waiting_since DATETIME
);

-- +goose Down
DROP TABLE automation_run_logins;
