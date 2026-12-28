-- +goose Up
ALTER TABLE review ADD COLUMN account_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE review DROP COLUMN account_id;
