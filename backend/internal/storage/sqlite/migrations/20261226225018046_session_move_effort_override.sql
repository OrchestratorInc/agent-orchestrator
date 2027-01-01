-- +goose Up
ALTER TABLE sessions ADD COLUMN move_effort_override BOOLEAN;

-- +goose Down
ALTER TABLE sessions DROP COLUMN move_effort_override;
