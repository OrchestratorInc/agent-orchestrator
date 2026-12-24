-- Add the V2 blocked report state and blocked watches, and let a waiting report
-- keep when its wait should end (ao report --waiting --for) in settlement_deadline.
-- SQLite cannot ALTER a CHECK constraint in place, so the CHECKs are rewritten in
-- the stored schema.

-- +goose NO TRANSACTION
-- +goose Up
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK (state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''waiting'', ''silent''))',
    'CHECK (state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''waiting'', ''silent'', ''blocked''))')
WHERE type = 'table' AND name = 'reports';
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK ((state = ''done'' AND settlement_deadline IS NOT NULL) OR (state <> ''done'' AND settlement_deadline IS NULL))',
    'CHECK ((state = ''done'' AND settlement_deadline IS NOT NULL) OR state = ''waiting'' OR (state NOT IN (''done'', ''waiting'') AND settlement_deadline IS NULL))')
WHERE type = 'table' AND name = 'reports';
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK (match_state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''any'', ''silent''))',
    'CHECK (match_state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''any'', ''silent'', ''blocked''))')
WHERE type = 'table' AND name = 'orchestrator_follow_ups';
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS orchestrator_blocked_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO orchestrator_blocked_schema_guard (valid)
SELECT CASE WHEN instr((SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'reports'), '''silent'', ''blocked''))') > 0
    AND instr((SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'reports'), 'OR state = ''waiting'' OR') > 0
    AND instr((SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_follow_ups'), '''silent'', ''blocked''))') > 0
    THEN 1 ELSE 0 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE orchestrator_blocked_schema_guard;
-- +goose StatementEnd

-- +goose Down
-- Refuse a rollback while rows use the value the restored CHECKs reject.
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS orchestrator_blocked_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO orchestrator_blocked_schema_guard (valid)
SELECT CASE WHEN EXISTS (SELECT 1 FROM reports WHERE state = 'blocked')
    OR EXISTS (SELECT 1 FROM orchestrator_follow_ups WHERE match_state = 'blocked')
    THEN 0 ELSE 1 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE orchestrator_blocked_schema_guard;
-- +goose StatementEnd
-- A waiting report's expected end is only a hint; the restored CHECK rejects it.
-- +goose StatementBegin
UPDATE reports SET settlement_deadline = NULL WHERE state = 'waiting';
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK ((state = ''done'' AND settlement_deadline IS NOT NULL) OR state = ''waiting'' OR (state NOT IN (''done'', ''waiting'') AND settlement_deadline IS NULL))',
    'CHECK ((state = ''done'' AND settlement_deadline IS NOT NULL) OR (state <> ''done'' AND settlement_deadline IS NULL))')
WHERE type = 'table' AND name = 'reports';
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK (state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''waiting'', ''silent'', ''blocked''))',
    'CHECK (state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''waiting'', ''silent''))')
WHERE type = 'table' AND name = 'reports';
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql,
    'CHECK (match_state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''any'', ''silent'', ''blocked''))',
    'CHECK (match_state IN ('''', ''checkpoint'', ''needs_input'', ''stuck'', ''done'', ''any'', ''silent''))')
WHERE type = 'table' AND name = 'orchestrator_follow_ups';
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
