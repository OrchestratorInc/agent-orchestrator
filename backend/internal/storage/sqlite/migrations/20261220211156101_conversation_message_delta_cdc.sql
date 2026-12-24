-- +goose Up
-- +goose StatementBegin
DROP TRIGGER IF EXISTS conversation_messages_cdc_insert;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TRIGGER IF EXISTS conversation_messages_cdc_update;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER conversation_messages_cdc_insert AFTER INSERT ON conversation_messages BEGIN
  INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
  SELECT s.project_id, s.id, 'session_updated',
    CASE
      WHEN NEW.role = 'assistant' AND NEW.streaming = 1
      THEN json_object('id', s.id, 'sessionId', s.id, 'conversationId', c.id, 'chatDelta', json('true'), 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END))
      ELSE json_object('id', s.id, 'sessionId', s.id, 'conversationId', c.id, 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END))
    END,
    NEW.updated_at
  FROM conversations c JOIN sessions s ON s.id = c.current_session_id WHERE c.id = NEW.conversation_id
  UNION ALL
  SELECT s.project_id, s.id, 'session_updated',
    json_object('id', s.id, 'sessionId', s.id, 'reviewId', r.id, 'conversationId', c.id, 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)),
    NEW.updated_at
  FROM conversations c JOIN review r ON r.id = c.current_review_id JOIN sessions s ON s.id = r.session_id WHERE c.id = NEW.conversation_id;
END;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER conversation_messages_cdc_update AFTER UPDATE ON conversation_messages WHEN OLD.revision <> NEW.revision BEGIN
  INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
  SELECT s.project_id, s.id, 'session_updated',
    CASE
      WHEN NEW.role = 'assistant' AND OLD.streaming = 1 AND NEW.streaming = 1 AND OLD.provider_item_id = NEW.provider_item_id
      THEN json_object('id', s.id, 'sessionId', s.id, 'conversationId', c.id, 'chatDelta', json('true'), 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END))
      ELSE json_object('id', s.id, 'sessionId', s.id, 'conversationId', c.id, 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END))
    END,
    NEW.updated_at
  FROM conversations c JOIN sessions s ON s.id = c.current_session_id WHERE c.id = NEW.conversation_id
  UNION ALL
  SELECT s.project_id, s.id, 'session_updated',
    json_object('id', s.id, 'sessionId', s.id, 'reviewId', r.id, 'conversationId', c.id, 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)),
    NEW.updated_at
  FROM conversations c JOIN review r ON r.id = c.current_review_id JOIN sessions s ON s.id = r.session_id WHERE c.id = NEW.conversation_id;
END;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TRIGGER IF EXISTS conversation_messages_cdc_insert;
-- +goose StatementEnd
-- +goose StatementBegin
DROP TRIGGER IF EXISTS conversation_messages_cdc_update;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER conversation_messages_cdc_insert AFTER INSERT ON conversation_messages BEGIN
  INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
  SELECT s.project_id, s.id, 'session_updated', json_object('id', s.id, 'sessionId', s.id, 'conversationId', c.id, 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)), NEW.updated_at FROM conversations c JOIN sessions s ON s.id = c.current_session_id WHERE c.id = NEW.conversation_id
  UNION ALL SELECT s.project_id, s.id, 'session_updated', json_object('id', s.id, 'sessionId', s.id, 'reviewId', r.id, 'conversationId', c.id, 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)), NEW.updated_at FROM conversations c JOIN review r ON r.id = c.current_review_id JOIN sessions s ON s.id = r.session_id WHERE c.id = NEW.conversation_id;
END;
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER conversation_messages_cdc_update AFTER UPDATE ON conversation_messages WHEN OLD.revision <> NEW.revision BEGIN
  INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
  SELECT s.project_id, s.id, 'session_updated', json_object('id', s.id, 'sessionId', s.id, 'conversationId', c.id, 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)), NEW.updated_at FROM conversations c JOIN sessions s ON s.id = c.current_session_id WHERE c.id = NEW.conversation_id
  UNION ALL SELECT s.project_id, s.id, 'session_updated', json_object('id', s.id, 'sessionId', s.id, 'reviewId', r.id, 'conversationId', c.id, 'activity', s.activity_state, 'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)), NEW.updated_at FROM conversations c JOIN review r ON r.id = c.current_review_id JOIN sessions s ON s.id = r.session_id WHERE c.id = NEW.conversation_id;
END;
-- +goose StatementEnd
