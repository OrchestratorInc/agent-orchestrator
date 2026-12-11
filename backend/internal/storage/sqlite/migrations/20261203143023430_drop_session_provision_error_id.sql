-- +goose Up
-- Error IDs are removed. The column added by
-- 20261129095254135_session_provision_error_id.sql shipped in nightly builds
-- only, and nothing reads or writes it any more.
ALTER TABLE sessions DROP COLUMN provision_error_id;

-- +goose Down
ALTER TABLE sessions ADD COLUMN provision_error_id TEXT NOT NULL DEFAULT '';
