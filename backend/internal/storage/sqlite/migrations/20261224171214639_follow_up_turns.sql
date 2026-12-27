-- +goose Up
ALTER TABLE orchestrator_follow_ups ADD COLUMN created_turn_id TEXT NOT NULL DEFAULT '';
ALTER TABLE orchestrator_follow_ups ADD COLUMN fired_turn_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE orchestrator_follow_ups DROP COLUMN fired_turn_id;
ALTER TABLE orchestrator_follow_ups DROP COLUMN created_turn_id;
