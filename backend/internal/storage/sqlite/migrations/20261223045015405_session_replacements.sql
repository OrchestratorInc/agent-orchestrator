-- +goose Up
-- A session that takes over the worktree and branch of an older session that
-- could not resume records the older session here. Rows are kept after either
-- session is deleted. There is deliberately no foreign key.
CREATE TABLE session_replacements (
    new_session_id TEXT PRIMARY KEY,
    old_session_id TEXT NOT NULL,
    created_at     TIMESTAMP NOT NULL
);
CREATE INDEX idx_session_replacements_old ON session_replacements(old_session_id);

-- +goose Down
DROP TABLE session_replacements;
