-- +goose Up
ALTER TABLE automations ADD COLUMN continue_session BOOLEAN NOT NULL DEFAULT FALSE
    CHECK (continue_session IN (0, 1));

-- +goose Down
ALTER TABLE automations DROP COLUMN continue_session;
