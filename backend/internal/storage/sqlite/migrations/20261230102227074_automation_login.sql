-- +goose Up
CREATE TABLE automation_run_logins (
    run_id TEXT PRIMARY KEY REFERENCES automation_runs (id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    waiting_since DATETIME
);

CREATE TABLE chat_login_releases (
    turn_id TEXT PRIMARY KEY REFERENCES conversation_turns (id) ON DELETE CASCADE
);

-- +goose StatementBegin
CREATE TRIGGER finish_chat_login_release AFTER UPDATE OF state ON conversation_turns
WHEN OLD.state = 'queued' AND NEW.state <> 'queued'
BEGIN
    DELETE FROM chat_login_releases WHERE turn_id = OLD.id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER finish_chat_login_release;
DROP TABLE chat_login_releases;
DROP TABLE automation_run_logins;
