-- +goose Up
-- TouchUsageBinding and same-value UpsertUsageBinding only move updated_at,
-- and each one used to emit a session_updated that made clients refetch
-- /api/v1/sessions. Emit only when state or last_error_code changes.
DROP TRIGGER IF EXISTS usage_bindings_cdc_update;

-- +goose StatementBegin
CREATE TRIGGER usage_bindings_cdc_update AFTER UPDATE ON usage_bindings
WHEN OLD.state IS NOT NEW.state
  OR OLD.last_error_code IS NOT NEW.last_error_code
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES ((SELECT project_id FROM sessions WHERE id = NEW.session_id),
            NEW.session_id, 'session_updated', json_object('id', NEW.session_id), NEW.updated_at);
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS usage_bindings_cdc_update;

-- +goose StatementBegin
CREATE TRIGGER usage_bindings_cdc_update AFTER UPDATE ON usage_bindings BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES ((SELECT project_id FROM sessions WHERE id = NEW.session_id),
            NEW.session_id, 'session_updated', json_object('id', NEW.session_id), NEW.updated_at);
END;
-- +goose StatementEnd
