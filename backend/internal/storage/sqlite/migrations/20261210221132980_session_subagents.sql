-- +goose NO TRANSACTION
-- +goose Up
-- +goose StatementBegin
-- sessions.kind gains 'subagent'. reports.project_id loses its foreign key so a
-- subagent of a chat with no project can report to its parent; the row still
-- goes with its session. A note can hold a subagent's result. All are edited in
-- place, as 20261130152106684 did.
PRAGMA writable_schema=ON;

UPDATE sqlite_schema
SET sql = replace(
    sql,
    'CHECK (kind IN (''worker'', ''orchestrator'', ''bot''))',
    'CHECK (kind IN (''worker'', ''orchestrator'', ''bot'', ''subagent''))'
)
WHERE type = 'table' AND name = 'sessions';

UPDATE sqlite_schema
SET sql = replace(
    replace(
        sql,
        'project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE',
        'project_id TEXT NOT NULL'
    ),
    'CHECK (length(note) <= 1000)',
    'CHECK (length(note) <= 4000)'
)
WHERE type = 'table' AND name = 'reports';

PRAGMA writable_schema=RESET;

CREATE TEMP TABLE session_subagents_guard (
    widened INTEGER CHECK (widened = 2)
);
INSERT INTO session_subagents_guard
SELECT
    (SELECT COUNT(*) FROM sqlite_schema
     WHERE type = 'table' AND name = 'sessions'
       AND instr(sql, 'CHECK (kind IN (''worker'', ''orchestrator'', ''bot'', ''subagent''))') > 0) +
    (SELECT COUNT(*) FROM sqlite_schema
     WHERE type = 'table' AND name = 'reports'
       AND instr(sql, 'REFERENCES projects') = 0 AND instr(sql, 'CHECK (length(note) <= 4000)') > 0);
DROP TABLE session_subagents_guard;

CREATE INDEX idx_sessions_live_subagents ON sessions(parent_session_id) WHERE kind = 'subagent' AND is_terminated = 0;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE TEMP TABLE session_subagents_down_guard (
    subagents INTEGER CHECK (subagents = 0)
);
INSERT INTO session_subagents_down_guard
SELECT COUNT(*) FROM sessions WHERE kind = 'subagent';
DROP TABLE session_subagents_down_guard;

DROP INDEX idx_sessions_live_subagents;

DELETE FROM reports WHERE project_id = '' OR length(note) > 1000;

PRAGMA writable_schema=ON;

UPDATE sqlite_schema
SET sql = replace(
    sql,
    'CHECK (kind IN (''worker'', ''orchestrator'', ''bot'', ''subagent''))',
    'CHECK (kind IN (''worker'', ''orchestrator'', ''bot''))'
)
WHERE type = 'table' AND name = 'sessions';

UPDATE sqlite_schema
SET sql = replace(
    replace(
        sql,
        'project_id TEXT NOT NULL,',
        'project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,'
    ),
    'CHECK (length(note) <= 4000)',
    'CHECK (length(note) <= 1000)'
)
WHERE type = 'table' AND name = 'reports';

PRAGMA writable_schema=RESET;
-- +goose StatementEnd
