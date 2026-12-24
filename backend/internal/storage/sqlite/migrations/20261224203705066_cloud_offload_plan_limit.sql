-- +goose Up
-- NULL: no limit besides the plan. The old default wrote 2 for everyone, so a
-- stored 2 is not known to be a choice and becomes NULL; other numbers stay.
ALTER TABLE app_settings ADD COLUMN cloud_offload_worker_limit INTEGER
    CHECK (cloud_offload_worker_limit >= 1);
UPDATE app_settings SET cloud_offload_worker_limit = cloud_offload_max_workers
    WHERE cloud_offload_max_workers <> 2;
ALTER TABLE app_settings DROP COLUMN cloud_offload_max_workers;

-- +goose Down
ALTER TABLE app_settings ADD COLUMN cloud_offload_max_workers INTEGER NOT NULL DEFAULT 2
    CHECK (cloud_offload_max_workers BETWEEN 1 AND 10);
UPDATE app_settings SET cloud_offload_max_workers = min(cloud_offload_worker_limit, 10)
    WHERE cloud_offload_worker_limit IS NOT NULL;
ALTER TABLE app_settings DROP COLUMN cloud_offload_worker_limit;
