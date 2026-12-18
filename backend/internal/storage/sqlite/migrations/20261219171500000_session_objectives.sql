-- +goose Up
CREATE TABLE objectives (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    current_version INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL,
    updated_at TIMESTAMP NOT NULL
);

CREATE TABLE objective_versions (
    objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    criteria_json TEXT NOT NULL,
    restrictions TEXT NOT NULL DEFAULT '',
    rationale TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    PRIMARY KEY (objective_id, version)
);

CREATE TABLE session_objectives (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
    acceptance_version INTEGER NOT NULL,
    owned_criteria_json TEXT NOT NULL DEFAULT '[]',
    criteria_states_json TEXT NOT NULL DEFAULT '{}',
    updated_at TIMESTAMP NOT NULL
);

CREATE INDEX idx_session_objectives_objective_id ON session_objectives(objective_id);

-- +goose Down
DROP INDEX IF EXISTS idx_session_objectives_objective_id;
DROP TABLE IF EXISTS session_objectives;
DROP TABLE IF EXISTS objective_versions;
DROP TABLE IF EXISTS objectives;
