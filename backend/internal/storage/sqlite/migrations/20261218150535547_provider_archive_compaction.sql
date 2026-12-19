-- +goose Up
-- Settled turns drop their streamed deltas and superseded activity.started rows
-- from the provider archive. This index finds the later row that supersedes an
-- activity.started without scanning payloads. Building it reads the archive once.
CREATE INDEX idx_conversation_provider_events_activity_item
    ON conversation_provider_events(conversation_id, json_extract(payload_json, '$.providerItemId'), id)
    WHERE method IN ('activity.started', 'activity.completed');

-- Replay identities of compacted rows, so a replayed event stays a no-op.
CREATE TABLE conversation_provider_event_keys (
    conversation_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    provider_event_id TEXT NOT NULL,
    PRIMARY KEY (conversation_id, provider_event_id)
) WITHOUT ROWID;

-- One row: the archive id the retention sweep has compacted through.
CREATE TABLE conversation_provider_event_sweep (
    id               INTEGER PRIMARY KEY CHECK (id = 1),
    swept_through_id INTEGER NOT NULL
);
INSERT INTO conversation_provider_event_sweep (id, swept_through_id) VALUES (1, 0);

-- +goose Down
DROP TABLE IF EXISTS conversation_provider_event_sweep;
DROP TABLE IF EXISTS conversation_provider_event_keys;
DROP INDEX IF EXISTS idx_conversation_provider_events_activity_item;
