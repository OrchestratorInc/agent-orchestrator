-- +goose Up
-- Off by default: the app's Notifications revamp preview (Developer mode). The
-- app keeps it in step with its own switch; while it is off the daemon records
-- no session-reply notifications.
ALTER TABLE app_settings ADD COLUMN notifications_revamp INTEGER NOT NULL DEFAULT 0
    CHECK (notifications_revamp IN (0, 1));

-- +goose Down
ALTER TABLE app_settings DROP COLUMN notifications_revamp;
