-- +goose Up
ALTER TABLE projects ADD COLUMN default_color TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE projects DROP COLUMN default_color;
