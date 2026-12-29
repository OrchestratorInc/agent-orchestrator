-- +goose Up
ALTER TABLE review ADD COLUMN claude_history_dir TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE review DROP COLUMN claude_history_dir;
