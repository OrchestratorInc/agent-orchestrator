-- +goose Up
ALTER TABLE automations ADD COLUMN owner_id TEXT NOT NULL DEFAULT '';
ALTER TABLE automations ADD COLUMN owner_name TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE automations DROP COLUMN owner_name;
ALTER TABLE automations DROP COLUMN owner_id;
