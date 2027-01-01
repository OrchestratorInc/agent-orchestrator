-- +goose Up
-- Folders group a project's sessions in its list, or standalone sessions when
-- project_id is NULL. A session is in at most one, and a folder holds sessions
-- only: folders do not nest.
CREATE TABLE session_folders (
    id         TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects (id) ON DELETE CASCADE,
    name       TEXT NOT NULL COLLATE NOCASE CHECK (name <> ''),
    -- The agent session that made the folder; empty when the user did. Not a
    -- reference: the folder outlives the session.
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    UNIQUE (project_id, name)
);

CREATE TABLE session_folder_members (
    session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
    folder_id  TEXT NOT NULL REFERENCES session_folders (id) ON DELETE CASCADE
);

CREATE INDEX idx_session_folder_members_folder ON session_folder_members (folder_id);

-- UNIQUE (project_id, name) lets NULL project_ids repeat a name.
CREATE UNIQUE INDEX idx_session_folders_standalone_name ON session_folders (name) WHERE project_id IS NULL;

-- Every change publishes one project-level session_updated, with no project
-- for standalone folders: change_log accepts only its known event types. A row
-- whose project or folder is already gone publishes nothing.
-- +goose StatementBegin
CREATE TRIGGER session_folders_cdc_insert AFTER INSERT ON session_folders
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NEW.project_id, NULL, 'session_updated', '{"sessionFolders":true}', CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER session_folders_cdc_update AFTER UPDATE ON session_folders
WHEN OLD.name <> NEW.name COLLATE BINARY
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NEW.project_id, NULL, 'session_updated', '{"sessionFolders":true}', CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER session_folders_cdc_delete AFTER DELETE ON session_folders
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT OLD.project_id, NULL, 'session_updated', '{"sessionFolders":true}', CURRENT_TIMESTAMP
    WHERE OLD.project_id IS NULL OR EXISTS (SELECT 1 FROM projects WHERE id = OLD.project_id);
END;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER session_folder_members_cdc_insert AFTER INSERT ON session_folder_members
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT f.project_id, NULL, 'session_updated', '{"sessionFolders":true}', CURRENT_TIMESTAMP
    FROM session_folders AS f WHERE f.id = NEW.folder_id;
END;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER session_folder_members_cdc_update AFTER UPDATE ON session_folder_members
WHEN OLD.folder_id <> NEW.folder_id
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT f.project_id, NULL, 'session_updated', '{"sessionFolders":true}', CURRENT_TIMESTAMP
    FROM session_folders AS f WHERE f.id = NEW.folder_id;
END;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER session_folder_members_cdc_delete AFTER DELETE ON session_folder_members
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT f.project_id, NULL, 'session_updated', '{"sessionFolders":true}', CURRENT_TIMESTAMP
    FROM session_folders AS f WHERE f.id = OLD.folder_id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TABLE IF EXISTS session_folder_members;
DROP TABLE IF EXISTS session_folders;
