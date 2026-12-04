-- +goose Up
-- +goose StatementBegin
-- The bot repos a worker was started on, so a restore looks only at those:
-- a repo the worker never used cannot block it. A repo removed from the bot
-- drops out of its workers, and a session's rows go with it.
CREATE TABLE session_bot_repos (
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    bot_repo_id TEXT NOT NULL REFERENCES bot_repos (id) ON DELETE CASCADE,
    PRIMARY KEY (session_id, bot_repo_id)
);
CREATE INDEX idx_session_bot_repos_repo ON session_bot_repos (bot_repo_id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
-- Same guard as the bots migration: refuse while a bot session exists, before
-- any worker's repos are dropped.
CREATE TEMP TABLE session_bot_repos_down_guard (
    bot_sessions INTEGER CHECK (bot_sessions = 0)
);
INSERT INTO session_bot_repos_down_guard
SELECT COUNT(*) FROM sessions WHERE kind = 'bot';
DROP TABLE session_bot_repos_down_guard;

DROP INDEX IF EXISTS idx_session_bot_repos_repo;
DROP TABLE IF EXISTS session_bot_repos;
-- +goose StatementEnd
