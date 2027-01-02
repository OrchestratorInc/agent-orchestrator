-- +goose Up
CREATE INDEX idx_conversation_turns_auth_completed
    ON conversation_turns(conversation_id, branch_id, completed_at DESC)
    WHERE state = 'completed' AND rolled_back_at IS NULL AND provider_turn_id <> '';

-- +goose Down
DROP INDEX IF EXISTS idx_conversation_turns_auth_completed;
