-- +goose Up
CREATE TABLE task_assignments (
    parent_turn_id TEXT NOT NULL,
    worker_session_id TEXT NOT NULL,
    parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    assigned_at TIMESTAMP NOT NULL,
    PRIMARY KEY (parent_turn_id, worker_session_id, assigned_at)
);
CREATE INDEX task_assignments_worker ON task_assignments(worker_session_id, assigned_at);
CREATE INDEX task_assignments_parent ON task_assignments(parent_session_id, assigned_at);

ALTER TABLE reports ADD COLUMN delivered_turn_id TEXT NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE reports DROP COLUMN delivered_turn_id;
DROP TABLE task_assignments;
