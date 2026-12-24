-- +goose Up
ALTER TABLE review ADD COLUMN workspace_checkout_run_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE review DROP COLUMN workspace_checkout_run_id;
