-- +goose Up
-- Bots no longer have an objective. The update trigger names the column, so it
-- is dropped first and made again without it.
-- +goose StatementBegin
DROP TRIGGER IF EXISTS bots_cdc_update;
-- +goose StatementEnd
ALTER TABLE bots DROP COLUMN objective;
-- +goose StatementBegin
CREATE TRIGGER bots_cdc_update
AFTER UPDATE ON bots
WHEN OLD.name <> NEW.name
    OR OLD.color <> NEW.color
    OR OLD.settings <> NEW.settings
    OR OLD.runtime <> NEW.runtime
    OR OLD.home_session_id IS NOT NEW.home_session_id
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NULL, NULL, 'bot_updated', json_object('botId', NEW.id), CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TRIGGER IF EXISTS bots_cdc_update;
-- +goose StatementEnd
ALTER TABLE bots ADD COLUMN objective TEXT NOT NULL DEFAULT '';
-- +goose StatementBegin
CREATE TRIGGER bots_cdc_update
AFTER UPDATE ON bots
WHEN OLD.name <> NEW.name
    OR OLD.color <> NEW.color
    OR OLD.objective <> NEW.objective
    OR OLD.settings <> NEW.settings
    OR OLD.runtime <> NEW.runtime
    OR OLD.home_session_id IS NOT NEW.home_session_id
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NULL, NULL, 'bot_updated', json_object('botId', NEW.id), CURRENT_TIMESTAMP);
END;
-- +goose StatementEnd
