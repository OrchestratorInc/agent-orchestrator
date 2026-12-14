-- +goose Up
ALTER TABLE reports ADD COLUMN delivered_turn_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE reports DROP COLUMN delivered_turn_id;
