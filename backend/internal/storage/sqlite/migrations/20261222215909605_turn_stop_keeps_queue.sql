-- +goose Up
-- 1 while AO, and not the user, is stopping this running turn: the messages queued behind it go on when it ends.
ALTER TABLE conversation_turns ADD COLUMN stop_keeps_queue INTEGER NOT NULL DEFAULT 0 CHECK (stop_keeps_queue IN (0, 1));

-- +goose Down
ALTER TABLE conversation_turns DROP COLUMN stop_keeps_queue;
