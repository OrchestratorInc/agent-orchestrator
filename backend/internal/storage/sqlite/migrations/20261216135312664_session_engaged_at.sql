-- +goose Up
ALTER TABLE sessions ADD COLUMN engaged_at TIMESTAMP;

-- +goose Down
ALTER TABLE sessions DROP COLUMN engaged_at;
