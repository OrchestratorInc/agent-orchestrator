-- +goose Up
-- A Stop whose turn has not settled. Messages queued by cutoff stay cancelled when the daemon restarts first.
CREATE TABLE conversation_queue_stops (
    conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    cutoff TIMESTAMP NOT NULL,
    harness TEXT NOT NULL DEFAULT ''
);

-- +goose Down
DROP TABLE conversation_queue_stops;
