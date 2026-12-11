-- +goose Up
-- +goose StatementBegin
CREATE TRIGGER shell_terminals_rename_cdc
AFTER UPDATE OF title, title_explicit ON shell_terminals
WHEN NEW.session_id IS NOT NULL AND (OLD.title <> NEW.title OR OLD.title_explicit <> NEW.title_explicit)
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT sessions.project_id, NEW.session_id, 'session_updated',
        json_object('id', NEW.session_id, 'shellTerminalHandleId', NEW.handle_id), CURRENT_TIMESTAMP
    FROM sessions WHERE sessions.id = NEW.session_id;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER IF EXISTS shell_terminals_rename_cdc;
