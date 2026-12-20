-- +goose NO TRANSACTION
-- +goose Up
-- +goose StatementBegin
-- Bots (local) need two new words in existing CHECK lists:
--   sessions.kind        'bot'       a bot's long-lived home session. It is
--                                    separate from 'orchestrator' so no legacy
--                                    project-orchestrator behaviour applies.
--   change_log.event_type 'bot_created', 'bot_updated', 'bot_deleted'
--                                    emitted by the triggers on bots and
--                                    bot_repos (next migration).
--
-- SQLite has no ALTER CONSTRAINT. Rebuilding sessions or change_log would
-- invalidate the many CDC triggers that read them, so, as 0140 did, widen only
-- the two CHECK declarations in sqlite_schema and force a schema reload. The
-- replacements are exact and guarded by a postcondition below.
PRAGMA writable_schema=ON;

UPDATE sqlite_schema
SET sql = replace(
    sql,
    'CHECK (kind IN (''worker'', ''orchestrator''))',
    'CHECK (kind IN (''worker'', ''orchestrator'', ''bot''))'
)
WHERE type = 'table' AND name = 'sessions';

UPDATE sqlite_schema
SET sql = replace(
    sql,
    '''review_run_updated''
        )',
    '''review_run_updated'',
            ''bot_created'',
            ''bot_updated'',
            ''bot_deleted''
        )'
)
WHERE type = 'table' AND name = 'change_log';

PRAGMA writable_schema=RESET;

CREATE TEMP TABLE bots_schema_vocabulary_guard (
    widened INTEGER CHECK (widened = 2)
);
INSERT INTO bots_schema_vocabulary_guard
SELECT
    (SELECT COUNT(*) FROM sqlite_schema
     WHERE type = 'table' AND name = 'sessions'
       AND instr(sql, 'CHECK (kind IN (''worker'', ''orchestrator'', ''bot''))') > 0) +
    (SELECT COUNT(*) FROM sqlite_schema
     WHERE type = 'table' AND name = 'change_log'
       AND instr(sql, '''bot_created''') > 0 AND instr(sql, '''bot_updated''') > 0
       AND instr(sql, '''bot_deleted''') > 0);
DROP TABLE bots_schema_vocabulary_guard;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
-- Bot rows cannot be described by the narrower vocabulary, so they go first.
DELETE FROM change_log WHERE event_type IN ('bot_created', 'bot_updated', 'bot_deleted');

CREATE TEMP TABLE bots_schema_vocabulary_down_guard (
    bot_sessions INTEGER CHECK (bot_sessions = 0)
);
INSERT INTO bots_schema_vocabulary_down_guard
SELECT COUNT(*) FROM sessions WHERE kind = 'bot';
DROP TABLE bots_schema_vocabulary_down_guard;

PRAGMA writable_schema=ON;

UPDATE sqlite_schema
SET sql = replace(
    sql,
    'CHECK (kind IN (''worker'', ''orchestrator'', ''bot''))',
    'CHECK (kind IN (''worker'', ''orchestrator''))'
)
WHERE type = 'table' AND name = 'sessions';

UPDATE sqlite_schema
SET sql = replace(
    sql,
    '''review_run_updated'',
            ''bot_created'',
            ''bot_updated'',
            ''bot_deleted''
        )',
    '''review_run_updated''
        )'
)
WHERE type = 'table' AND name = 'change_log';

PRAGMA writable_schema=RESET;
-- +goose StatementEnd
