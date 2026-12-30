-- The agent's options live in driver memory; config_options_revision lets this trigger announce them.

-- +goose Up
-- +goose StatementBegin
ALTER TABLE conversations ADD COLUMN config_options_revision INTEGER NOT NULL DEFAULT 0;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER conversation_turn_settings_cdc_update
AFTER UPDATE OF model, reasoning_effort, approval_mode, opencode_mode, auto_compact_window, config_options_revision ON conversations
WHEN (COALESCE(NEW.current_session_id, NEW.session_id) IS NOT NULL OR NEW.current_review_id IS NOT NULL) AND (
    OLD.model IS NOT NEW.model
    OR OLD.reasoning_effort IS NOT NEW.reasoning_effort
    OR OLD.approval_mode IS NOT NEW.approval_mode
    OR OLD.opencode_mode IS NOT NEW.opencode_mode
    OR OLD.auto_compact_window IS NOT NEW.auto_compact_window
    OR OLD.config_options_revision <> NEW.config_options_revision
) BEGIN
  INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
  SELECT s.project_id, s.id, 'session_updated', json_object('id', s.id, 'sessionId', s.id, 'conversationId', NEW.id, 'turnSettings', json('true'), 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)), NEW.updated_at
  FROM sessions s WHERE s.id = COALESCE(NEW.current_session_id, NEW.session_id)
  UNION ALL
  SELECT s.project_id, s.id, 'session_updated', json_object('id', s.id, 'sessionId', s.id, 'reviewId', r.id, 'conversationId', NEW.id, 'turnSettings', json('true'), 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)), NEW.updated_at
  FROM review r JOIN sessions s ON s.id = r.session_id WHERE r.id = NEW.current_review_id;
END;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TRIGGER IF EXISTS conversation_turn_settings_cdc_update;
-- +goose StatementEnd
-- +goose StatementBegin
ALTER TABLE conversations DROP COLUMN config_options_revision;
-- +goose StatementEnd
