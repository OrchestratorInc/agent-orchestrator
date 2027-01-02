-- +goose Up
-- When the user saved the file from chat, NULL for any other file. A saved
-- file is registered as soon as the session has a registered one.
ALTER TABLE session_artifacts ADD COLUMN saved_at TIMESTAMP;

-- +goose Down
ALTER TABLE session_artifacts DROP COLUMN saved_at;
