-- +goose Up
CREATE INDEX idx_conversation_messages_stamp
    ON conversation_messages(conversation_id, updated_at, revision);
CREATE INDEX idx_conversation_activities_stamp
    ON conversation_activities(conversation_id, updated_at, revision);
CREATE INDEX idx_conversation_turns_hidden
    ON conversation_turns(conversation_id, rolled_back_at, completed_at, state)
    WHERE rolled_back_at IS NOT NULL OR state = 'cancelled';

-- +goose Down
DROP INDEX IF EXISTS idx_conversation_turns_hidden;
DROP INDEX IF EXISTS idx_conversation_activities_stamp;
DROP INDEX IF EXISTS idx_conversation_messages_stamp;
