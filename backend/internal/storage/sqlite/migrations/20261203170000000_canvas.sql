-- +goose Up
-- Off by default: the design canvas (Developer mode) gives new chat sessions
-- the canvas tools and shows the Canvas tab.
ALTER TABLE app_settings ADD COLUMN canvas INTEGER NOT NULL DEFAULT 0
    CHECK (canvas IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN canvas;
