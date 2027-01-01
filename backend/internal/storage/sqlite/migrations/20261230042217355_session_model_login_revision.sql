-- +goose Up
ALTER TABLE sessions ADD COLUMN model_login_revision TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE sessions DROP COLUMN model_login_revision;
