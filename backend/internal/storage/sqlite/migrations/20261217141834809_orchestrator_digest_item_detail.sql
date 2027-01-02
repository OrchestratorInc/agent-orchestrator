-- +goose Up
ALTER TABLE orchestrator_digest_items ADD COLUMN detail TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE orchestrator_digest_items DROP COLUMN detail;
