-- +goose Up
-- Delivered reports older than report_retention_days are deleted while report_retention is on.
ALTER TABLE app_settings ADD COLUMN report_retention INTEGER NOT NULL DEFAULT 1
    CHECK (report_retention IN (0, 1));
ALTER TABLE app_settings ADD COLUMN report_retention_days INTEGER NOT NULL DEFAULT 90
    CHECK (report_retention_days >= 1);

-- +goose Down
ALTER TABLE app_settings DROP COLUMN report_retention_days;
ALTER TABLE app_settings DROP COLUMN report_retention;
