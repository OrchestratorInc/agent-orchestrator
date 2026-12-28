-- +goose Up
ALTER TABLE conversations ADD COLUMN replaced_approval_mode TEXT;

-- +goose Down
ALTER TABLE conversations DROP COLUMN replaced_approval_mode;
