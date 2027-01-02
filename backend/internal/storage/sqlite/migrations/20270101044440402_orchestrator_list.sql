-- +goose Up
CREATE INDEX idx_sessions_orchestrators ON sessions(project_id, num) WHERE kind = 'orchestrator';

-- +goose Down
DROP INDEX IF EXISTS idx_sessions_orchestrators;
