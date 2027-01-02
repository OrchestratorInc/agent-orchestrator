-- +goose Up
-- An open approval or question is part of a session's derived status, so its
-- settling, or the rollback of its turn, is a session change too. No conversationId in the payload: clients
-- take an event that has one as a change to the chat only.
-- +goose StatementBegin
CREATE TRIGGER conversation_activities_settled_session_cdc
AFTER UPDATE OF status ON conversation_activities
WHEN OLD.status = 'pending' AND NEW.status <> 'pending' AND NEW.kind IN ('approval', 'user_input')
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, s.id, 'session_updated',
           json_object('id', s.id, 'activity', s.activity_state,
                       'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)),
           NEW.updated_at
    FROM conversations c
    JOIN sessions s ON s.id = c.current_session_id
    WHERE c.id = NEW.conversation_id;
END;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE TRIGGER conversation_turns_rolled_back_interaction_session_cdc
AFTER UPDATE OF rolled_back_at ON conversation_turns
WHEN OLD.rolled_back_at IS NULL AND NEW.rolled_back_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM conversation_activities a
    WHERE a.turn_id = NEW.id AND a.kind IN ('approval', 'user_input') AND a.status = 'pending')
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, s.id, 'session_updated',
           json_object('id', s.id, 'activity', s.activity_state,
                       'isTerminated', json(CASE WHEN s.is_terminated THEN 'true' ELSE 'false' END)),
           NEW.rolled_back_at
    FROM conversations c
    JOIN sessions s ON s.id = c.current_session_id
    WHERE c.id = NEW.conversation_id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS conversation_turns_rolled_back_interaction_session_cdc;
DROP TRIGGER IF EXISTS conversation_activities_settled_session_cdc;
