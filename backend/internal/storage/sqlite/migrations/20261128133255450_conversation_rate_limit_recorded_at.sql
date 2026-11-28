-- +goose Up
-- When the stored quota reading was taken. Its reset countdowns are relative to
-- this moment, so a reader can age them and drop a window that has reset.
ALTER TABLE conversations ADD COLUMN rate_limit_recorded_at TIMESTAMP;

-- +goose Down
ALTER TABLE conversations DROP COLUMN rate_limit_recorded_at;
