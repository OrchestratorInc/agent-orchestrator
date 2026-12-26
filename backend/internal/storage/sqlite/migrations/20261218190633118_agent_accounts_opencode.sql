-- OpenCode accounts: besides the computer's own OpenCode login, add the
-- opencode provider to the provider constraint of the account tables (limit
-- readings already take any provider). OpenCode keeps a single login, so only
-- the computer's own account exists today, but the tables must accept it and a
-- session's binding must name it. SQLite cannot ALTER a CHECK constraint, so
-- rewrite the tables' schema text; their rows, keys and indexes are unchanged.
-- writable_schema changes run outside a transaction; RESET forces SQLite to
-- reparse the schema.

-- +goose NO TRANSACTION
-- +goose Up
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql, 'CHECK (provider IN (''claude'', ''codex'', ''agy''))', 'CHECK (provider IN (''claude'', ''codex'', ''agy'', ''opencode''))')
WHERE type = 'table'
    AND name IN ('agent_accounts', 'agent_account_defaults', 'session_agent_accounts')
    AND instr(sql, 'CHECK (provider IN (''claude'', ''codex'', ''agy''))') > 0;
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS opencode_account_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO opencode_account_schema_guard (valid)
SELECT CASE WHEN (
    SELECT COUNT(*) FROM sqlite_master
    WHERE type = 'table'
        AND name IN ('agent_accounts', 'agent_account_defaults', 'session_agent_accounts')
        AND instr(sql, 'CHECK (provider IN (''claude'', ''codex'', ''agy'', ''opencode''))') > 0
) = 3 THEN 1 ELSE 0 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE opencode_account_schema_guard;
-- +goose StatementEnd
-- Every session that exists already ran on the computer's own OpenCode login,
-- as 0210 records for Claude and Codex: a default account picked later leaves
-- it there, and its usage counts for the login it used.
-- +goose StatementBegin
INSERT INTO session_agent_accounts (session_id, provider, account_id, bound_at)
SELECT sessions.id, 'opencode', 'device-opencode', sessions.created_at
FROM sessions
WHERE NOT EXISTS (
    SELECT 1 FROM session_agent_accounts a
    WHERE a.session_id = sessions.id AND a.provider = 'opencode'
);
-- +goose StatementEnd

-- +goose Down
-- Refuse a rollback while any opencode row other than the computer's own
-- bindings this migration recorded would violate the restored CHECK. The check
-- runs before anything changes: outside a transaction, a refusal after the
-- delete below would leave those bindings gone.
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS opencode_account_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO opencode_account_schema_guard (valid)
SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_accounts WHERE provider = 'opencode')
    OR EXISTS (SELECT 1 FROM agent_account_defaults WHERE provider = 'opencode')
    OR EXISTS (SELECT 1 FROM session_agent_accounts WHERE provider = 'opencode' AND account_id <> 'device-opencode')
    THEN 0 ELSE 1 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE opencode_account_schema_guard;
-- +goose StatementEnd
-- +goose StatementBegin
DELETE FROM session_agent_accounts WHERE provider = 'opencode' AND account_id = 'device-opencode';
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql, 'CHECK (provider IN (''claude'', ''codex'', ''agy'', ''opencode''))', 'CHECK (provider IN (''claude'', ''codex'', ''agy''))')
WHERE type = 'table'
    AND name IN ('agent_accounts', 'agent_account_defaults', 'session_agent_accounts');
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
