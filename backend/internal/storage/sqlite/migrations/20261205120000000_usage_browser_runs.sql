-- +goose Up
-- Unsent browser command and run counts, per session and mode ("run" for
-- browser_run scripts, "command" for single commands). counter names come
-- from a fixed list in the daemon, so each session holds a bounded number of
-- rows. Nothing here names a page, script or argument.
CREATE TABLE usage_browser_run_counts (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('run', 'command')),
    counter TEXT NOT NULL,
    value INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, mode, counter)
);

-- +goose Down
DROP TABLE IF EXISTS usage_browser_run_counts;
