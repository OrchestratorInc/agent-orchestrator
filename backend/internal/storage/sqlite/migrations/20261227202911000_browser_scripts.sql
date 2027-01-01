-- +goose Up
ALTER TABLE app_settings ADD COLUMN browser_scripts INTEGER NOT NULL DEFAULT 1
    CHECK (browser_scripts IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN browser_scripts;
