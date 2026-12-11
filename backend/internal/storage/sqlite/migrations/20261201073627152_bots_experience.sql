-- +goose Up
-- Off by default: the app hides the bot UI. Bots, their API and the CLI work
-- either way; this only says whether the app shows them.
ALTER TABLE app_settings ADD COLUMN bots_experience INTEGER NOT NULL DEFAULT 0
    CHECK (bots_experience IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN bots_experience;
