-- +goose Up
-- +goose StatementBegin
ALTER TABLE app_settings ADD COLUMN limit_agent_fallback TEXT NOT NULL DEFAULT '';
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE app_settings DROP COLUMN limit_agent_fallback;
-- +goose StatementEnd
