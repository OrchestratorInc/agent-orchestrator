-- +goose Up
ALTER TABLE projects ADD COLUMN orchestrator_id TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN identity_revision INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX projects_orchestrator_id ON projects (orchestrator_id) WHERE orchestrator_id <> '';
ALTER TABLE sessions ADD COLUMN identity_revision_told INTEGER NOT NULL DEFAULT 0;

-- +goose Down
DROP INDEX projects_orchestrator_id;
ALTER TABLE sessions DROP COLUMN identity_revision_told;
ALTER TABLE projects DROP COLUMN identity_revision;
ALTER TABLE projects DROP COLUMN orchestrator_id;
