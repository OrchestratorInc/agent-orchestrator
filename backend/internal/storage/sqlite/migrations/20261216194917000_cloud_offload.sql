-- +goose Up
-- Off by default: "Let my orchestrators use Orchestrator Cloud when this
-- computer is busy". When on, orchestrators may start up to
-- cloud_offload_max_workers cloud workers themselves.
ALTER TABLE app_settings ADD COLUMN cloud_offload INTEGER NOT NULL DEFAULT 0
    CHECK (cloud_offload IN (0, 1));
ALTER TABLE app_settings ADD COLUMN cloud_offload_max_workers INTEGER NOT NULL DEFAULT 2
    CHECK (cloud_offload_max_workers BETWEEN 1 AND 10);

-- +goose Down
ALTER TABLE app_settings DROP COLUMN cloud_offload_max_workers;
ALTER TABLE app_settings DROP COLUMN cloud_offload;
