-- +goose Up
ALTER TABLE session_interface_transition_messages ADD COLUMN sender_name TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE session_interface_transition_messages DROP COLUMN sender_name;
