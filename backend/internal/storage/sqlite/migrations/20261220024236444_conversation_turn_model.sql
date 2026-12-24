-- +goose Up
ALTER TABLE conversation_turns ADD COLUMN model TEXT NOT NULL DEFAULT '';
ALTER TABLE conversation_turns ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE conversation_turns DROP COLUMN reasoning_effort;
ALTER TABLE conversation_turns DROP COLUMN model;
