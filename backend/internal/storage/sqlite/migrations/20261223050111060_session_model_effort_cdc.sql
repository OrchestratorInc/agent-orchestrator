-- +goose Up
-- Agent lists show each session's model and effort. A chat changes them after
-- the start, so send the session event when they change. Keep the main session
-- trigger unchanged and do not move updated_at or board recency.
-- +goose StatementBegin
CREATE TRIGGER sessions_model_effort_cdc_update
AFTER UPDATE OF model, effort ON sessions
WHEN OLD.model <> NEW.model OR OLD.effort <> NEW.effort
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NEW.project_id, NEW.id, 'session_updated',
        json_object('id', NEW.id, 'model', NEW.model, 'effort', NEW.effort),
        CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER sessions_model_effort_cdc_update;
