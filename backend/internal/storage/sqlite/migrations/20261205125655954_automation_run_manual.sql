-- +goose Up
-- A manual run was started by a person (Run now), not by the schedule. It can
-- run while its automation is paused and is never superseded by a scheduled
-- occurrence that comes due while it waits.
ALTER TABLE automation_runs ADD COLUMN manual BOOLEAN NOT NULL DEFAULT FALSE CHECK (manual IN (0, 1));

-- +goose Down
ALTER TABLE automation_runs DROP COLUMN manual;
