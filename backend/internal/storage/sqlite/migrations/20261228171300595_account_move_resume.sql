-- +goose Up
ALTER TABLE session_interface_transitions ADD COLUMN resume_turn_id TEXT NOT NULL DEFAULT '';
ALTER TABLE session_interface_transitions ADD COLUMN resume_harness TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE session_interface_transitions DROP COLUMN resume_harness;
ALTER TABLE session_interface_transitions DROP COLUMN resume_turn_id;
