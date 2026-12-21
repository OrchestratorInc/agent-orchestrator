-- +goose Up
-- The switch row a held queued turn was released after, and its place in that queue
-- (1 = first to run). A message queued behind a usage limit keeps the sequence it was
-- sent at, which is before the "Switched" row, but it runs on the new agent; clients
-- place the turn just after this row, in queue order. The place is stored rather than
-- counted on read because a history page carries only the turns with rows in it.
ALTER TABLE conversation_turns ADD COLUMN released_after_sequence INTEGER;
ALTER TABLE conversation_turns ADD COLUMN released_rank INTEGER;

-- +goose Down
ALTER TABLE conversation_turns DROP COLUMN released_rank;
ALTER TABLE conversation_turns DROP COLUMN released_after_sequence;
