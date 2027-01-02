-- +goose Up
ALTER TABLE sessions ADD COLUMN browser_temporary INTEGER NOT NULL DEFAULT 0 CHECK (browser_temporary IN (0, 1));

-- +goose Down
ALTER TABLE sessions DROP COLUMN browser_temporary;
