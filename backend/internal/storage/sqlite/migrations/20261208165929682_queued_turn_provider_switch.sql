-- +goose Up
-- The agent a queued message was sent to while another agent was still working, as
-- the switch request to run when the message's turn comes. Empty for every other
-- turn, and again once that switch has run.
ALTER TABLE conversation_turns ADD COLUMN provider_switch_json TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE conversation_turns DROP COLUMN provider_switch_json;
