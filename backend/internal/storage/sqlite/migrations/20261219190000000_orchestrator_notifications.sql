-- +goose Up
ALTER TABLE app_settings ADD COLUMN orchestrator_needs_you_notifications INTEGER NOT NULL DEFAULT 1
    CHECK (orchestrator_needs_you_notifications IN (0, 1));
ALTER TABLE app_settings ADD COLUMN orchestrator_routine_notifications INTEGER NOT NULL DEFAULT 0
    CHECK (orchestrator_routine_notifications IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN orchestrator_routine_notifications;
ALTER TABLE app_settings DROP COLUMN orchestrator_needs_you_notifications;
