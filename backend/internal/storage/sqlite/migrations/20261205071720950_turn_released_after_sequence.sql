-- +goose Up
-- The switch row a held queued turn was released after. A message queued behind a
-- usage limit keeps the sequence it was sent at, which is before the "Switched" row,
-- but it runs on the new agent; clients place the turn just after this row.
ALTER TABLE conversation_turns ADD COLUMN released_after_sequence INTEGER;

-- +goose Down
ALTER TABLE conversation_turns DROP COLUMN released_after_sequence;
