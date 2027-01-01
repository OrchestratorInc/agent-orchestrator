-- Add the waiting report state, the system silent report state and silent
-- watches, and record each worker's latest turn. SQLite cannot ALTER a CHECK
-- constraint in place, so the two CHECKs are rewritten in the stored schema.

-- +goose NO TRANSACTION
-- +goose Up
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK (state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done''))',
    'CHECK (state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''waiting'', ''silent''))')
WHERE type = 'table' AND name = 'reports';
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK (match_state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''any''))',
    'CHECK (match_state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''any'', ''silent''))')
WHERE type = 'table' AND name = 'orchestrator_follow_ups';
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS worker_silent_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO worker_silent_schema_guard (valid)
SELECT CASE WHEN instr((SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'reports'), '''waiting'', ''silent''))') > 0
    AND instr((SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_follow_ups'), '''any'', ''silent''))') > 0
    THEN 1 ELSE 0 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE worker_silent_schema_guard;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TABLE IF NOT EXISTS worker_turns (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    turn_started_at TIMESTAMP,
    turn_ended_at TIMESTAMP
);
-- +goose StatementEnd

-- +goose Down
-- Refuse a rollback while rows use the new values the restored CHECKs reject.
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS worker_silent_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO worker_silent_schema_guard (valid)
SELECT CASE WHEN EXISTS (SELECT 1 FROM reports WHERE state IN ('waiting', 'silent'))
    OR EXISTS (SELECT 1 FROM orchestrator_follow_ups WHERE match_state = 'silent')
    THEN 0 ELSE 1 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE worker_silent_schema_guard;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE IF EXISTS worker_turns;
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK (state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''waiting'', ''silent''))',
    'CHECK (state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done''))')
WHERE type = 'table' AND name = 'reports';
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK (match_state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''any'', ''silent''))',
    'CHECK (match_state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''any''))')
WHERE type = 'table' AND name = 'orchestrator_follow_ups';
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
