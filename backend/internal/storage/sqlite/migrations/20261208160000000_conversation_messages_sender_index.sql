-- +goose Up
-- Messages one session sent another, by sender and time. The report-claims
-- query tells an orchestrator's message to one session from a broadcast to
-- many by counting what else its sender sent within a minute.
CREATE INDEX idx_conversation_messages_sender_created
    ON conversation_messages (sender_session_id, created_at, conversation_id)
    WHERE sender_session_id <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_conversation_messages_sender_created;
