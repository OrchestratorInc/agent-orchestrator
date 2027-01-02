-- +goose Up
-- Bots are retired: Orchestrator V2 shows projects as orchestrators instead.
-- Bots, their settings and their repos are deleted, not carried over. Their
-- sessions are kept, archived.
-- +goose StatementBegin
DELETE FROM change_log WHERE event_type IN ('bot_created', 'bot_updated', 'bot_deleted');
-- Archive every bot session as a standalone worker so none clutter the active
-- sidebar, no conversation is lost, and boot restore does not resurrect them.
DELETE FROM session_worktrees
WHERE state IN ('', 'removed')
  AND session_id IN (
      SELECT id FROM sessions
      WHERE kind = 'bot' OR bot_id IS NOT NULL OR bot_repo_id IS NOT NULL
         OR id IN (SELECT session_id FROM session_bot_repos)
  );
UPDATE notifications
SET status = 'read'
WHERE status = 'unread'
  AND session_id IN (
      SELECT id FROM sessions
      WHERE kind = 'bot' OR bot_id IS NOT NULL OR bot_repo_id IS NOT NULL
         OR id IN (SELECT session_id FROM session_bot_repos)
  );
UPDATE sessions
SET kind = CASE WHEN kind = 'bot' THEN 'worker' ELSE kind END,
    is_terminated = 1,
    activity_state = 'exited',
    is_pinned = 0,
    pinned_at = NULL
WHERE kind = 'bot' OR bot_id IS NOT NULL OR bot_repo_id IS NOT NULL
   OR id IN (SELECT session_id FROM session_bot_repos);
DROP INDEX IF EXISTS idx_session_bot_repos_repo;
DROP TABLE IF EXISTS session_bot_repos;
DROP TRIGGER IF EXISTS bot_repos_cdc_delete;
DROP TRIGGER IF EXISTS bot_repos_cdc_update;
DROP TRIGGER IF EXISTS bot_repos_cdc_insert;
DROP TRIGGER IF EXISTS bots_cdc_delete;
DROP TRIGGER IF EXISTS bots_cdc_update;
DROP TRIGGER IF EXISTS bots_cdc_insert;
DROP INDEX IF EXISTS idx_sessions_bot_repo;
DROP INDEX IF EXISTS idx_sessions_bot;
DROP INDEX IF EXISTS idx_bots_home_session;
-- +goose StatementEnd
ALTER TABLE sessions DROP COLUMN bot_repo_id;
ALTER TABLE sessions DROP COLUMN bot_id;
ALTER TABLE app_settings DROP COLUMN bots_experience;
-- +goose StatementBegin
DROP TABLE IF EXISTS bot_repos;
DROP TABLE IF EXISTS bots;
-- +goose StatementEnd

-- +goose StatementBegin
-- Take 'bot' back out of the two CHECK lists the bots vocabulary widened,
-- the same way it widened them.
PRAGMA writable_schema=ON;

UPDATE sqlite_schema
SET sql = replace(
    sql,
    'CHECK (kind IN (''worker'', ''orchestrator'', ''bot'', ''subagent''))',
    'CHECK (kind IN (''worker'', ''orchestrator'', ''subagent''))'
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

CREATE TEMP TABLE drop_bots_guard (
    narrowed INTEGER CHECK (narrowed = 0)
);
INSERT INTO drop_bots_guard
SELECT
    (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'sessions' AND instr(sql, '''bot''') > 0) +
    (SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'change_log' AND instr(sql, '''bot_created''') > 0) +
    (SELECT COUNT(*) FROM sqlite_schema WHERE name IN ('bots', 'bot_repos', 'session_bot_repos'));
DROP TABLE drop_bots_guard;
-- +goose StatementEnd

-- +goose Down
-- Bring back the bot schema exactly as the bot migrations made it, so an
-- older daemon finds it. The bots themselves are gone.
-- From 20261130152106684_bots_schema_vocabulary.sql.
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
    'CHECK (kind IN (''worker'', ''orchestrator'', ''subagent''))',
    'CHECK (kind IN (''worker'', ''orchestrator'', ''bot'', ''subagent''))'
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
       AND instr(sql, 'CHECK (kind IN (''worker'', ''orchestrator'', ''bot'', ''subagent''))') > 0) +
    (SELECT COUNT(*) FROM sqlite_schema
     WHERE type = 'table' AND name = 'change_log'
       AND instr(sql, '''bot_created''') > 0 AND instr(sql, '''bot_updated''') > 0
       AND instr(sql, '''bot_deleted''') > 0);
DROP TABLE bots_schema_vocabulary_guard;
-- +goose StatementEnd

-- From 20261130152106924_bots.sql.
-- +goose StatementBegin
-- Bots (local). A bot is a standalone, durable identity with settings. It owns
-- its repos directly and is unrelated to projects: bot sessions leave
-- project_id empty. Today's project orchestrators are untouched.
--
-- The bot's definition (name, color, objective, settings, repo origin URLs) is
-- kept apart from its local bindings (repo paths, home session) so a cloud
-- runtime can plug in later; runtime is 'local' for now. owner_id is the local
-- user until sharing exists. settings is a versioned JSON object, so new keys
-- never need a migration. There is no archive: deleting a bot removes its row,
-- its repos and its reports; its sessions stay as history with the link cleared.
CREATE TABLE bots (
    id              TEXT PRIMARY KEY,
    owner_id        TEXT NOT NULL DEFAULT 'local',
    name            TEXT NOT NULL,
    color           TEXT NOT NULL,
    objective       TEXT NOT NULL DEFAULT '',
    settings        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings)),
    runtime         TEXT NOT NULL DEFAULT 'local' CHECK (runtime IN ('local')),
    home_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
    created_at      TIMESTAMP NOT NULL,
    updated_at      TIMESTAMP NOT NULL
);
CREATE UNIQUE INDEX idx_bots_owner_name ON bots (owner_id, name);
CREATE INDEX idx_bots_home_session ON bots (home_session_id);

-- The repos one bot works on, owned by the bot. name is what `ao spawn --repo`
-- names, so it is unique per bot. setup holds env, symlinks, postCreate and
-- preRemove as a JSON object. Repos are identified by origin_url; path is this
-- machine's binding.
CREATE TABLE bot_repos (
    id             TEXT PRIMARY KEY,
    bot_id         TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    path           TEXT NOT NULL,
    origin_url     TEXT NOT NULL DEFAULT '',
    default_branch TEXT NOT NULL DEFAULT '',
    setup          TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(setup)),
    added_at       TIMESTAMP NOT NULL,
    UNIQUE (bot_id, name),
    UNIQUE (bot_id, path)
);
-- +goose StatementEnd

-- Set on every session a bot starts, including its home session. A removed
-- repo or deleted parent leaves the session in place with the link cleared.
ALTER TABLE sessions ADD COLUMN bot_id TEXT REFERENCES bots (id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN bot_repo_id TEXT REFERENCES bot_repos (id) ON DELETE SET NULL;
CREATE INDEX idx_sessions_bot ON sessions (bot_id) WHERE bot_id IS NOT NULL;
CREATE INDEX idx_sessions_bot_repo ON sessions (bot_repo_id) WHERE bot_repo_id IS NOT NULL;

-- CDC. Bots have no project, so their events carry neither project nor
-- session; the payload names the bot. A repo change is a change to its bot.
-- +goose StatementBegin
CREATE TRIGGER bots_cdc_insert
AFTER INSERT ON bots
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NULL, NULL, 'bot_created', json_object('botId', NEW.id), CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER bots_cdc_update
AFTER UPDATE ON bots
WHEN OLD.name <> NEW.name
    OR OLD.color <> NEW.color
    OR OLD.objective <> NEW.objective
    OR OLD.settings <> NEW.settings
    OR OLD.runtime <> NEW.runtime
    OR OLD.home_session_id IS NOT NEW.home_session_id
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NULL, NULL, 'bot_updated', json_object('botId', NEW.id), CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER bots_cdc_delete
AFTER DELETE ON bots
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NULL, NULL, 'bot_deleted', json_object('botId', OLD.id), CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER bot_repos_cdc_insert
AFTER INSERT ON bot_repos
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NULL, NULL, 'bot_updated', json_object('botId', NEW.bot_id, 'repos', json('true')), CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER bot_repos_cdc_update
AFTER UPDATE ON bot_repos
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NULL, NULL, 'bot_updated', json_object('botId', NEW.bot_id, 'repos', json('true')), CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER bot_repos_cdc_delete
AFTER DELETE ON bot_repos
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT NULL, NULL, 'bot_updated', json_object('botId', OLD.bot_id, 'repos', json('true')), CURRENT_TIMESTAMP
    -- A repo removed with its bot is covered by bot_deleted.
    WHERE EXISTS (SELECT 1 FROM bots WHERE id = OLD.bot_id);
END;
-- +goose StatementEnd

-- From 20261201073627152_bots_experience.sql.
-- Off by default: the app hides the bot UI. Bots, their API and the CLI work
-- either way; this only says whether the app shows them.
ALTER TABLE app_settings ADD COLUMN bots_experience INTEGER NOT NULL DEFAULT 0
    CHECK (bots_experience IN (0, 1));

-- From 20261204100000000_session_bot_repos.sql.
-- +goose StatementBegin
-- The bot repos a worker was started on, so a restore looks only at those:
-- a repo the worker never used cannot block it. A repo removed from the bot
-- drops out of its workers, and a session's rows go with it. position keeps
-- the order the repos were chosen in: a later repo's setup env wins over an
-- earlier one's, so restore rebuilds them in the same order.
CREATE TABLE session_bot_repos (
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    bot_repo_id TEXT NOT NULL REFERENCES bot_repos (id) ON DELETE CASCADE,
    position    INTEGER NOT NULL CHECK (position >= 0),
    PRIMARY KEY (session_id, bot_repo_id)
);
CREATE INDEX idx_session_bot_repos_repo ON session_bot_repos (bot_repo_id);
-- +goose StatementEnd

-- From 20261204100002889_drop_bot_objective.sql.
-- Bots no longer have an objective. The update trigger names the column, so it
-- is dropped first and made again without it.
-- +goose StatementBegin
DROP TRIGGER IF EXISTS bots_cdc_update;
-- +goose StatementEnd
ALTER TABLE bots DROP COLUMN objective;
-- +goose StatementBegin
CREATE TRIGGER bots_cdc_update
AFTER UPDATE ON bots
WHEN OLD.name <> NEW.name
    OR OLD.color <> NEW.color
    OR OLD.settings <> NEW.settings
    OR OLD.runtime <> NEW.runtime
    OR OLD.home_session_id IS NOT NEW.home_session_id
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NULL, NULL, 'bot_updated', json_object('botId', NEW.id), CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd
