-- +goose Up
-- Allow limit readings from any registered provider (such as Agy), not only
-- Claude Code and Codex.
CREATE TABLE agent_limit_readings_next (
    account_id       TEXT    NOT NULL CHECK (trim(account_id) <> ''),
    provider         TEXT    NOT NULL CHECK (trim(provider) <> ''),
    email            TEXT    NOT NULL DEFAULT '',
    plan             TEXT    NOT NULL DEFAULT '',
    window_id        TEXT    NOT NULL CHECK (trim(window_id) <> ''),
    label            TEXT    NOT NULL DEFAULT '',
    duration_minutes INTEGER NOT NULL DEFAULT 0,
    used_percent     REAL    NOT NULL,
    resets_at_ms     INTEGER,
    read_at_ms       INTEGER NOT NULL,
    org_id           TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (account_id, window_id, read_at_ms)
) WITHOUT ROWID;

INSERT INTO agent_limit_readings_next (
    account_id, provider, email, plan, window_id, label,
    duration_minutes, used_percent, resets_at_ms, read_at_ms, org_id
)
SELECT account_id, provider, email, plan, window_id, label,
       duration_minutes, used_percent, resets_at_ms, read_at_ms, org_id
FROM agent_limit_readings;

DROP TABLE agent_limit_readings;
ALTER TABLE agent_limit_readings_next RENAME TO agent_limit_readings;
CREATE INDEX agent_limit_readings_read_at ON agent_limit_readings (read_at_ms);

-- +goose Down
CREATE TABLE agent_limit_readings_previous (
    account_id       TEXT    NOT NULL CHECK (trim(account_id) <> ''),
    provider         TEXT    NOT NULL CHECK (provider IN ('claude', 'codex')),
    email            TEXT    NOT NULL DEFAULT '',
    plan             TEXT    NOT NULL DEFAULT '',
    window_id        TEXT    NOT NULL CHECK (trim(window_id) <> ''),
    label            TEXT    NOT NULL DEFAULT '',
    duration_minutes INTEGER NOT NULL DEFAULT 0,
    used_percent     REAL    NOT NULL,
    resets_at_ms     INTEGER,
    read_at_ms       INTEGER NOT NULL,
    org_id           TEXT    NOT NULL DEFAULT '',
    PRIMARY KEY (account_id, window_id, read_at_ms)
) WITHOUT ROWID;

INSERT INTO agent_limit_readings_previous (
    account_id, provider, email, plan, window_id, label,
    duration_minutes, used_percent, resets_at_ms, read_at_ms, org_id
)
SELECT account_id, provider, email, plan, window_id, label,
       duration_minutes, used_percent, resets_at_ms, read_at_ms, org_id
FROM agent_limit_readings
WHERE provider IN ('claude', 'codex');

DROP TABLE agent_limit_readings;
ALTER TABLE agent_limit_readings_previous RENAME TO agent_limit_readings;
CREATE INDEX agent_limit_readings_read_at ON agent_limit_readings (read_at_ms);
