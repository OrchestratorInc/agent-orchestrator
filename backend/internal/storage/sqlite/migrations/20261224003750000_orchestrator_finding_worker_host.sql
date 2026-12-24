-- +goose Up
-- Where the worker on a finding runs, if not on this computer: cloud, or another computer's name.
ALTER TABLE orchestrator_findings ADD COLUMN worker_host TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE orchestrator_findings DROP COLUMN worker_host;
