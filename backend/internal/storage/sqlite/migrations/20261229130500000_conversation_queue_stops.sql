-- +goose Up
-- A Stop whose turn has not settled. Messages queued by cutoff stay cancelled when the daemon restarts first.
CREATE TABLE conversation_queue_stops (
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    cutoff TIMESTAMP NOT NULL,
    harness TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (conversation_id, cutoff, harness)
);

-- +goose Down
DROP TABLE conversation_queue_stops;
