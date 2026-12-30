-- +goose Up
-- The host this computer's new chats and tests run on, by its ID. Empty is this
-- computer.
ALTER TABLE app_settings ADD COLUMN new_agents_host TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE app_settings DROP COLUMN new_agents_host;
