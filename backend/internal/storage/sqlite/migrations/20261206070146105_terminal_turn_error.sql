-- +goose Up
-- The provider's error when a Terminal UI agent's turn ended on one (Claude
-- Code's StopFailure: an unknown model, a usage limit, an expired login). ''
-- for a turn that answered, or failed without a reported error.
ALTER TABLE session_terminal_turns ADD COLUMN turn_error TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE session_terminal_turns DROP COLUMN turn_error;
