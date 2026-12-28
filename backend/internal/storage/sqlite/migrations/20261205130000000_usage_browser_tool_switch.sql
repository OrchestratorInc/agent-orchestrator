-- +goose Up
-- Browser tool use an agent's chat activity shows, per session and family.
-- family comes from a fixed list in the daemon, so each session holds at most
-- a few rows. count is unsent uses; first_at stays after a send so later
-- summaries can still tell whether Orchestrator's own browser came first.
-- No tool name, server, command or URL is stored.
CREATE TABLE usage_browser_tool_counts (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    family TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    first_at TIMESTAMP NOT NULL,
    PRIMARY KEY (session_id, family)
);

-- +goose Down
DROP TABLE IF EXISTS usage_browser_tool_counts;
