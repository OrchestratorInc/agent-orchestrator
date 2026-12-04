-- +goose Up
-- The orchestrator turn a report batch was delivered into, so a client can
-- tell which turn answers a worker's report without reading its text.
ALTER TABLE reports ADD COLUMN delivered_turn_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE reports DROP COLUMN delivered_turn_id;
