-- +goose Up
-- Sessions in other places that were started for a project's orchestrator here.
-- They are kept by project, not by link: a worker can start before the first
-- sync of its link.
CREATE TABLE workers_elsewhere (
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    place       TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    created_at  TIMESTAMP NOT NULL,
    PRIMARY KEY (project_id, place, session_id)
);

-- +goose Down
DROP TABLE workers_elsewhere;
