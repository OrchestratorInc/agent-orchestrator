-- +goose Up
-- The mode a person chose for a session that started in ask mode; empty keeps Codex read-only.
ALTER TABLE sessions ADD COLUMN raised_permissions TEXT NOT NULL DEFAULT '' CHECK (raised_permissions IN ('', 'accept-edits', 'auto', 'bypass-permissions'));

-- +goose Down
ALTER TABLE sessions DROP COLUMN raised_permissions;
