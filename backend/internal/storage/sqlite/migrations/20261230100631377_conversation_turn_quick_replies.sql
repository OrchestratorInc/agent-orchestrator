-- +goose Up
-- The one-click replies an orchestrator offered with a turn's message, as JSON:
-- the replies, and the conversation's latest sequence when they were offered.
-- A message of the user's after that sequence makes them stale.
ALTER TABLE conversation_turns ADD COLUMN quick_replies_json TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE conversation_turns DROP COLUMN quick_replies_json;
