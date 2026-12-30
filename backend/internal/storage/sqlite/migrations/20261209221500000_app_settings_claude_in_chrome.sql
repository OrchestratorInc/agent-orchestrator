-- +goose Up
-- Claude Code's Claude in Chrome for every Claude launch (Settings > Agents >
-- Claude Code): '' follows Claude's own setting, 'on' and 'off' override it.
ALTER TABLE app_settings ADD COLUMN claude_in_chrome TEXT NOT NULL DEFAULT ''
    CHECK (claude_in_chrome IN ('', 'on', 'off'));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN claude_in_chrome;
