-- +goose Up
ALTER TABLE app_settings ADD COLUMN isolate_claude_history INTEGER NOT NULL DEFAULT 0 CHECK (isolate_claude_history IN (0, 1));
ALTER TABLE sessions ADD COLUMN claude_history_dir TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE sessions DROP COLUMN claude_history_dir;
ALTER TABLE app_settings DROP COLUMN isolate_claude_history;
