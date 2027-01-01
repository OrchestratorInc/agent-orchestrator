-- +goose Up
-- The agent, model, and effort a session without a project starts with when
-- its spawn names none. '{}' leaves the client's last-used choice in place.
ALTER TABLE app_settings ADD COLUMN standalone_default TEXT NOT NULL DEFAULT '{}';

-- +goose Down
ALTER TABLE app_settings DROP COLUMN standalone_default;
