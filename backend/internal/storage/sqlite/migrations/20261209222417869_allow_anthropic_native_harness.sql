-- +goose NO TRANSACTION
-- +goose Up
PRAGMA writable_schema = ON;
UPDATE sqlite_master SET sql = replace(sql, '''fake''))', '''anthropic-native'', ''fake''))')
WHERE type = 'table' AND name = 'sessions' AND instr(sql, 'CHECK (harness IN (') > 0
  AND instr(sql, '''anthropic-native''') = 0;
PRAGMA writable_schema = RESET;
CREATE TEMP TABLE IF NOT EXISTS anthropic_native_guard (ok INTEGER NOT NULL CHECK (ok = 1));
INSERT INTO anthropic_native_guard VALUES (EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions' AND instr(sql, '''anthropic-native'', ') > 0));
DROP TABLE anthropic_native_guard;

-- +goose Down
CREATE TEMP TABLE IF NOT EXISTS anthropic_native_guard (ok INTEGER NOT NULL CHECK (ok = 1));
INSERT INTO anthropic_native_guard VALUES (NOT EXISTS (SELECT 1 FROM sessions WHERE harness = 'anthropic-native'));
DROP TABLE anthropic_native_guard;
PRAGMA writable_schema = ON;
UPDATE sqlite_master SET sql = replace(sql, '''anthropic-native'', ', '')
WHERE type = 'table' AND name = 'sessions' AND instr(sql, 'CHECK (harness IN (') > 0;
PRAGMA writable_schema = RESET;
CREATE TEMP TABLE IF NOT EXISTS anthropic_native_guard (ok INTEGER NOT NULL CHECK (ok = 1));
INSERT INTO anthropic_native_guard VALUES (EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions' AND instr(sql, '''fake''))') > 0 AND instr(sql, '''anthropic-native''') = 0));
DROP TABLE anthropic_native_guard;
