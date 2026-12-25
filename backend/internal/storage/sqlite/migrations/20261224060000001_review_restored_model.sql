-- +goose Up
ALTER TABLE review ADD COLUMN restored_reviewer_model TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE review DROP COLUMN restored_reviewer_model;
