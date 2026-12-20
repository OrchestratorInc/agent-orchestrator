-- +goose Up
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
ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL;
CREATE INDEX idx_sessions_bot ON sessions (bot_id) WHERE bot_id IS NOT NULL;
CREATE INDEX idx_sessions_bot_repo ON sessions (bot_repo_id) WHERE bot_repo_id IS NOT NULL;
CREATE INDEX idx_sessions_parent ON sessions (parent_session_id) WHERE parent_session_id IS NOT NULL;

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

-- +goose Down
-- +goose StatementBegin
-- Refuse before dropping anything: the vocabulary migration below refuses while
-- a bot session exists, and goose commits each Down on its own, so checking
-- only there would lose the bots, their repos and session links first.
CREATE TEMP TABLE bots_down_guard (
    bot_sessions INTEGER CHECK (bot_sessions = 0)
);
INSERT INTO bots_down_guard
SELECT COUNT(*) FROM sessions WHERE kind = 'bot';
DROP TABLE bots_down_guard;

DROP TRIGGER IF EXISTS bot_repos_cdc_delete;
DROP TRIGGER IF EXISTS bot_repos_cdc_update;
DROP TRIGGER IF EXISTS bot_repos_cdc_insert;
DROP TRIGGER IF EXISTS bots_cdc_delete;
DROP TRIGGER IF EXISTS bots_cdc_update;
DROP TRIGGER IF EXISTS bots_cdc_insert;
DROP INDEX IF EXISTS idx_sessions_parent;
DROP INDEX IF EXISTS idx_sessions_bot_repo;
DROP INDEX IF EXISTS idx_sessions_bot;
-- +goose StatementEnd
ALTER TABLE sessions DROP COLUMN parent_session_id;
ALTER TABLE sessions DROP COLUMN bot_repo_id;
ALTER TABLE sessions DROP COLUMN bot_id;
-- +goose StatementBegin
DROP TABLE IF EXISTS bot_repos;
DROP TABLE IF EXISTS bots;
-- +goose StatementEnd
