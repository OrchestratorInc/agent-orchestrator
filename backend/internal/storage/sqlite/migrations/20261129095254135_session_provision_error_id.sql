-- +goose Up
-- The error ID of a start that failed after the API had already answered
-- (pkg/errid): ten digits naming the place and cause, or empty when the failure
-- had none. It is written and cleared in the same statement as
-- provision_error, so it reaches clients with the same provision_state change.
ALTER TABLE sessions ADD COLUMN provision_error_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE sessions DROP COLUMN provision_error_id;
