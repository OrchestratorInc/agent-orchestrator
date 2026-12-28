-- +goose Up
ALTER TABLE reports ADD COLUMN target_session_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE reports DROP COLUMN target_session_id;
