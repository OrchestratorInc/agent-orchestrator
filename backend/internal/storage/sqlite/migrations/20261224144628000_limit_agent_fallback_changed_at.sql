-- +goose Up
-- +goose StatementBegin
ALTER TABLE app_settings ADD COLUMN limit_agent_fallback_changed_at TIMESTAMP;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE app_settings DROP COLUMN limit_agent_fallback_changed_at;
-- +goose StatementEnd
