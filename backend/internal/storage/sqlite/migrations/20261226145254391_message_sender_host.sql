-- +goose Up
-- A sender on another machine: that machine's host id, and the session and project there.
ALTER TABLE conversation_messages ADD COLUMN sender_host_id TEXT NOT NULL DEFAULT '';
ALTER TABLE conversation_messages ADD COLUMN sender_host_session_id TEXT NOT NULL DEFAULT '';
ALTER TABLE conversation_messages ADD COLUMN sender_host_project_id TEXT NOT NULL DEFAULT '';
ALTER TABLE session_interface_transition_messages ADD COLUMN sender_host_id TEXT NOT NULL DEFAULT '';
ALTER TABLE session_interface_transition_messages ADD COLUMN sender_host_session_id TEXT NOT NULL DEFAULT '';
ALTER TABLE session_interface_transition_messages ADD COLUMN sender_host_project_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE session_interface_transition_messages DROP COLUMN sender_host_project_id;
ALTER TABLE session_interface_transition_messages DROP COLUMN sender_host_session_id;
ALTER TABLE session_interface_transition_messages DROP COLUMN sender_host_id;
ALTER TABLE conversation_messages DROP COLUMN sender_host_project_id;
ALTER TABLE conversation_messages DROP COLUMN sender_host_session_id;
ALTER TABLE conversation_messages DROP COLUMN sender_host_id;
