-- +goose Up
-- The open ao.sessions.state_rollup window: per-status counts and durations
-- plus each live session's current display status. One JSON row, so a crash
-- or force quit loses nothing and the next start sends it as "recovered".
CREATE TABLE telemetry_session_state_rollup (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    state TEXT NOT NULL
);

-- +goose Down
DROP TABLE telemetry_session_state_rollup;
