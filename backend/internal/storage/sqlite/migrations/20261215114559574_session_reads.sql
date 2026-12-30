-- +goose Up
-- How far the person has read each session: the last reply an agent finished
-- and the reply position a client reported as read. Kept apart from sessions so
-- reading a session never bumps its revision (its triggers publish the change).
CREATE TABLE session_reads (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    reply_at TIMESTAMP,
    read_at TIMESTAMP
);

-- +goose Down
DROP TABLE IF EXISTS session_reads;
