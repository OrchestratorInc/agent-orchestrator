-- Record whether a session's auto-review toggle was set for that session
-- itself. A session that was never set this way follows its project's "Auto
-- review PRs" setting when that setting changes; one that was keeps its value.
-- Existing rows start as following the project.

-- +goose Up
-- +goose StatementBegin
ALTER TABLE sessions ADD COLUMN auto_review_explicit INTEGER NOT NULL DEFAULT 0;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE sessions DROP COLUMN auto_review_explicit;
-- +goose StatementEnd
