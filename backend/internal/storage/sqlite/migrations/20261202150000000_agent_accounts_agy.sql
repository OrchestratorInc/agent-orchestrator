-- Agy accounts: besides the computer's own login, an agy account is an agy
-- folder (--gemini_dir=) that keeps its own sign-in in a file. Add the agy
-- provider to the provider constraint of the account tables (limit readings
-- already take any provider). SQLite cannot ALTER a CHECK constraint, so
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
SET sql = replace(sql, 'CHECK (provider IN (''claude'', ''codex''))', 'CHECK (provider IN (''claude'', ''codex'', ''agy''))')
WHERE type = 'table'
    AND name IN ('agent_accounts', 'agent_account_defaults', 'session_agent_accounts')
    AND instr(sql, 'CHECK (provider IN (''claude'', ''codex''))') > 0;
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS agy_account_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO agy_account_schema_guard (valid)
SELECT CASE WHEN (
    SELECT COUNT(*) FROM sqlite_master
    WHERE type = 'table'
        AND name IN ('agent_accounts', 'agent_account_defaults', 'session_agent_accounts')
        AND instr(sql, 'CHECK (provider IN (''claude'', ''codex'', ''agy''))') > 0
) = 3 THEN 1 ELSE 0 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE agy_account_schema_guard;
-- +goose StatementEnd
-- Every session that exists already ran on the computer's own agy login, as
-- 0210 records for Claude and Codex: a default account picked later leaves it
-- there, and its usage counts for the login it used.
-- +goose StatementBegin
INSERT INTO session_agent_accounts (session_id, provider, account_id, bound_at)
SELECT sessions.id, 'agy', 'device-agy', sessions.created_at
FROM sessions
WHERE NOT EXISTS (
    SELECT 1 FROM session_agent_accounts a
    WHERE a.session_id = sessions.id AND a.provider = 'agy'
);
-- +goose StatementEnd

-- +goose Down
-- Refuse a rollback while any agy row other than the computer's own bindings
-- this migration recorded would violate the restored CHECK. The check runs
-- before anything changes: outside a transaction, a refusal after the delete
-- below would leave those bindings gone.
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS agy_account_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO agy_account_schema_guard (valid)
SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_accounts WHERE provider = 'agy')
    OR EXISTS (SELECT 1 FROM agent_account_defaults WHERE provider = 'agy')
    OR EXISTS (SELECT 1 FROM session_agent_accounts WHERE provider = 'agy' AND account_id <> 'device-agy')
    THEN 0 ELSE 1 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE agy_account_schema_guard;
-- +goose StatementEnd
-- +goose StatementBegin
DELETE FROM session_agent_accounts WHERE provider = 'agy' AND account_id = 'device-agy';
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql, 'CHECK (provider IN (''claude'', ''codex'', ''agy''))', 'CHECK (provider IN (''claude'', ''codex''))')
WHERE type = 'table'
    AND name IN ('agent_accounts', 'agent_account_defaults', 'session_agent_accounts');
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
