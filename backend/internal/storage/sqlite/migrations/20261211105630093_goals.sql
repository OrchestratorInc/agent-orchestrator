-- +goose Up
-- +goose StatementBegin
-- Goals: a user's objective that the project's orchestrator breaks into steps,
-- each step served by one worker session. state is the durable intent set by
-- explicit actions; step and goal display status is derived at read time from
-- session, PR and report facts and is never stored here.
CREATE TABLE goals (
    id                  TEXT PRIMARY KEY,
    project_id          TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    objective           TEXT NOT NULL CHECK (length(objective) BETWEEN 1 AND 8000),
    acceptance_criteria TEXT NOT NULL DEFAULT '' CHECK (length(acceptance_criteria) <= 4000),
    state               TEXT NOT NULL CHECK (state IN ('planning', 'review', 'running', 'paused', 'cancelled')),
    require_approval    INTEGER NOT NULL DEFAULT 1 CHECK (require_approval IN (0, 1)),
    pause_on_failure    INTEGER NOT NULL DEFAULT 0 CHECK (pause_on_failure IN (0, 1)),
    max_parallel        INTEGER NOT NULL DEFAULT 3 CHECK (max_parallel BETWEEN 1 AND 10),
    planner_session_id  TEXT REFERENCES sessions (id) ON DELETE SET NULL,
    plan_summary        TEXT NOT NULL DEFAULT '' CHECK (length(plan_summary) <= 4000),
    plan_revision       INTEGER NOT NULL DEFAULT 0 CHECK (plan_revision >= 0),
    -- Counts plan requests: a replan asks again with the next number, and a
    -- plan the planner saves for an earlier request is refused.
    plan_request        INTEGER NOT NULL DEFAULT 0 CHECK (plan_request >= 0),
    created_at          TIMESTAMP NOT NULL,
    updated_at          TIMESTAMP NOT NULL
);
CREATE INDEX idx_goals_project ON goals (project_id, created_at, id);
CREATE INDEX idx_goals_state ON goals (state);
CREATE INDEX idx_goals_planner_session ON goals (planner_session_id) WHERE planner_session_id IS NOT NULL;

CREATE TABLE goal_steps (
    id                       TEXT PRIMARY KEY,
    goal_id                  TEXT NOT NULL REFERENCES goals (id) ON DELETE CASCADE,
    step_key                 TEXT NOT NULL CHECK (length(step_key) BETWEEN 1 AND 64),
    position                 INTEGER NOT NULL CHECK (position >= 0),
    title                    TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    detail                   TEXT NOT NULL DEFAULT '' CHECK (length(detail) <= 8000),
    acceptance_criteria      TEXT NOT NULL DEFAULT '' CHECK (length(acceptance_criteria) <= 4000),
    depends_on               TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on)),
    -- No foreign key: a worker deleted later must not make its attempt look
    -- unstarted, or the runner would start it again.
    session_id               TEXT,
    resolution               TEXT NOT NULL DEFAULT 'open' CHECK (resolution IN ('open', 'done', 'failed', 'skipped')),
    resolution_note          TEXT NOT NULL DEFAULT '' CHECK (length(resolution_note) <= 1000),
    attempt                  INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    -- The attempt whose failure the planner was told about.
    replan_requested_attempt INTEGER NOT NULL DEFAULT 0 CHECK (replan_requested_attempt >= 0),
    -- The attempt whose failure the runner handled (pausing the goal when it
    -- pauses on failure), told or not.
    failure_seen_attempt     INTEGER NOT NULL DEFAULT 0 CHECK (failure_seen_attempt >= 0),
    created_at               TIMESTAMP NOT NULL,
    updated_at               TIMESTAMP NOT NULL,
    UNIQUE (goal_id, step_key)
);
CREATE INDEX idx_goal_steps_goal ON goal_steps (goal_id, position, id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE goal_steps;
DROP TABLE goals;
-- +goose StatementEnd
