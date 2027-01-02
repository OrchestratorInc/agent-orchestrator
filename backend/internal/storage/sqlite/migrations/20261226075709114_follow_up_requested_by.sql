-- +goose Up
ALTER TABLE orchestrator_follow_ups ADD COLUMN requested_by TEXT NOT NULL DEFAULT '' CHECK (requested_by IN ('', 'user', 'orchestrator'));
UPDATE orchestrator_follow_ups SET requested_by = 'orchestrator'
WHERE (target_kind = 'worker' AND target_session_id != '') OR fire_mode = 'unless_event_by';

-- +goose Down
ALTER TABLE orchestrator_follow_ups DROP COLUMN requested_by;
