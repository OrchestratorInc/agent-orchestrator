-- +goose Up
-- +goose StatementBegin
-- Reports a bot's workers send with `ao report`. They go to the bot's home
-- session, so they are kept apart from project reports (which go to a
-- project's orchestrator and need a project). A report is removed with its
-- bot or its session. outputs is a JSON array of {kind, reference, label}.
CREATE TABLE bot_reports (
    id           TEXT PRIMARY KEY,
    bot_id       TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
    session_id   TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    state        TEXT NOT NULL DEFAULT '' CHECK (state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done')),
    note         TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
    message      TEXT NOT NULL DEFAULT '' CHECK (length(message) <= 1000),
    outputs      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(outputs) AND json_type(outputs) = 'array'),
    created_at   TIMESTAMP NOT NULL,
    available_at TIMESTAMP NOT NULL,
    delivered_at TIMESTAMP,
    attempts     INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error   TEXT NOT NULL DEFAULT '',
    CHECK (message = '' OR (state = '' AND note = '')),
    CHECK ((state = '' AND note = '') OR (state <> '' AND length(trim(note)) > 0))
);
CREATE INDEX idx_bot_reports_due ON bot_reports (available_at, created_at, id) WHERE delivered_at IS NULL;
CREATE INDEX idx_bot_reports_session ON bot_reports (session_id, created_at, id);
CREATE INDEX idx_bot_reports_bot ON bot_reports (bot_id, created_at, id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
-- Same guard as the bots migration: refuse while a bot session exists, before
-- any report is dropped.
CREATE TEMP TABLE bot_reports_down_guard (
    bot_sessions INTEGER CHECK (bot_sessions = 0)
);
INSERT INTO bot_reports_down_guard
SELECT COUNT(*) FROM sessions WHERE kind = 'bot';
DROP TABLE bot_reports_down_guard;

DROP INDEX IF EXISTS idx_bot_reports_bot;
DROP INDEX IF EXISTS idx_bot_reports_session;
DROP INDEX IF EXISTS idx_bot_reports_due;
DROP TABLE IF EXISTS bot_reports;
-- +goose StatementEnd
