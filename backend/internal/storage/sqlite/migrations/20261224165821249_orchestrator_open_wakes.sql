-- +goose Up
CREATE TABLE orchestrator_open_wakes (
    wake_key TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    data TEXT NOT NULL,
    opened_at TIMESTAMP NOT NULL
);

CREATE INDEX idx_orchestrator_open_wakes_session ON orchestrator_open_wakes(session_id);

-- +goose Down
DROP TABLE orchestrator_open_wakes;
