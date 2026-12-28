-- +goose Up
CREATE TABLE orchestrator_prompt_launches (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    controller_generation TEXT NOT NULL,
    prompt_key TEXT NOT NULL
);

-- +goose Down
DROP TABLE orchestrator_prompt_launches;
