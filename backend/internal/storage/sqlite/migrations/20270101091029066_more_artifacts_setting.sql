-- +goose Up
-- Off by default: the More Artifacts preview (Settings > General, in Developer
-- mode), which edits slides and other document types in the artifact viewer.
ALTER TABLE app_settings ADD COLUMN more_artifacts INTEGER NOT NULL DEFAULT 0
    CHECK (more_artifacts IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN more_artifacts;
