-- +goose Up
-- The Cloud session that started this session on this computer, as JSON; empty for every other session.
ALTER TABLE sessions ADD COLUMN cloud_origin TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE sessions DROP COLUMN cloud_origin;
