-- "artifacts" tells the app to reread the session list as well as the chat: the list holds the files a card opens.

-- +goose Up
-- +goose StatementBegin
CREATE TRIGGER conversation_turn_artifacts_cdc_update
AFTER UPDATE OF artifacts_json ON conversation_turns
WHEN OLD.artifacts_json <> NEW.artifacts_json BEGIN
  INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
  SELECT s.project_id, s.id, 'session_updated', json_object('id', s.id, 'sessionId', s.id, 'reviewId', NEW.handled_by_review_id, 'conversationId', NEW.conversation_id, 'artifacts', json('true'), 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)), COALESCE(NEW.completed_at, NEW.started_at, NEW.requested_at)
  FROM sessions s WHERE s.id = NEW.handled_by_session_id;
END;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TRIGGER IF EXISTS conversation_turn_artifacts_cdc_update;
-- +goose StatementEnd
