-- +goose NO TRANSACTION
-- +goose Up
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql, 'CHECK (length(prompt) BETWEEN 1 AND 4096)', 'CHECK (length(prompt) >= 1)')
WHERE type = 'table' AND name = 'automations'
    AND instr(sql, 'CHECK (length(prompt) BETWEEN 1 AND 4096)') > 0;
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS automation_prompt_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO automation_prompt_schema_guard (valid)
SELECT CASE WHEN instr(COALESCE(sql, ''), 'prompt        TEXT NOT NULL CHECK (length(prompt) >= 1)') > 0 THEN 1 ELSE 0 END
FROM (SELECT (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'automations') AS sql);
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE automation_prompt_schema_guard;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE TEMP TABLE IF NOT EXISTS automation_prompt_schema_guard (valid INTEGER NOT NULL CHECK (valid = 1));
-- +goose StatementEnd
-- +goose StatementBegin
INSERT INTO automation_prompt_schema_guard (valid)
SELECT CASE WHEN EXISTS (SELECT 1 FROM automations WHERE length(CAST(prompt AS BLOB)) > 4096)
    OR NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'automations'
        AND (instr(sql, 'CHECK (length(prompt) >= 1)') > 0
            OR instr(sql, 'CHECK (length(prompt) BETWEEN 1 AND 4096)') > 0))
    THEN 0 ELSE 1 END;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TABLE automation_prompt_schema_guard;
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = ON;
-- +goose StatementEnd
-- +goose StatementBegin
UPDATE sqlite_master
SET sql = replace(sql, 'CHECK (length(prompt) >= 1)', 'CHECK (length(prompt) BETWEEN 1 AND 4096)')
WHERE type = 'table' AND name = 'automations'
    AND instr(sql, 'CHECK (length(prompt) >= 1)') > 0;
-- +goose StatementEnd
-- +goose StatementBegin
PRAGMA writable_schema = RESET;
-- +goose StatementEnd
