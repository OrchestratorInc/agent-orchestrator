-- Let a pull request watch wait for needs_user: ready for review, ready to merge, or stuck.

-- +goose Up
-- +goose StatementBegin
CREATE TABLE orchestrator_follow_ups_next (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'event_watch', 'worker_reminder')),
    target_session_id TEXT NOT NULL DEFAULT '',
    due_at TIMESTAMP,
    match_state TEXT NOT NULL DEFAULT '' CHECK (match_state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done', 'any', 'silent', 'blocked')),
    instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0 AND length(instruction) <= 1000),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fired', 'canceled', 'timed_out', 'satisfied')),
    created_by_session_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    fired_report_id TEXT NOT NULL DEFAULT '',
    target_kind TEXT NOT NULL DEFAULT 'worker' CHECK (target_kind IN ('worker', 'user', 'pr')),
    match_event TEXT NOT NULL DEFAULT '' CHECK (match_event IN ('', 'user_replied', 'question_answered', 'user_returned', 'addressed', 'review_requested', 'new_commits', 'ci_finished', 'closed', 'needs_user')),
    fire_mode TEXT NOT NULL CHECK (fire_mode IN ('on_event', 'at_time', 'unless_event_by')),
    related_ref TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts BETWEEN 1 AND 10),
    pr_seen TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT '',
    created_turn_id TEXT NOT NULL DEFAULT '',
    fired_turn_id TEXT NOT NULL DEFAULT '',
    requested_by TEXT NOT NULL DEFAULT '' CHECK (requested_by IN ('', 'user', 'orchestrator')),
    CHECK (kind <> 'timer' OR due_at IS NOT NULL),
    CHECK (kind <> 'event_watch' OR target_kind IN ('user', 'pr') OR (match_state <> '' AND target_session_id <> '')),
    CHECK (target_kind <> 'user' OR (match_state = '' AND target_session_id = '' AND (kind = 'timer' OR match_event <> ''))),
    CHECK (target_kind <> 'pr' OR (kind = 'event_watch' AND match_state = '' AND target_session_id = '' AND match_event <> '' AND related_ref <> '')),
    CHECK (fire_mode <> 'unless_event_by' OR (due_at IS NOT NULL AND match_event <> '')),
    CHECK ((status = 'open') = (closed_at IS NULL))
);
INSERT INTO orchestrator_follow_ups_next (
    id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
    created_by_session_id, created_at, closed_at, fired_report_id, target_kind, match_event,
    fire_mode, related_ref, attempts, max_attempts, pr_seen, outcome, created_turn_id, fired_turn_id, requested_by
)
SELECT
    id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
    created_by_session_id, created_at, closed_at, fired_report_id, target_kind, match_event,
    fire_mode, related_ref, attempts, max_attempts, pr_seen, outcome, created_turn_id, fired_turn_id, requested_by
FROM orchestrator_follow_ups;
DROP TABLE orchestrator_follow_ups;
ALTER TABLE orchestrator_follow_ups_next RENAME TO orchestrator_follow_ups;
CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE TABLE orchestrator_follow_ups_next (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'event_watch', 'worker_reminder')),
    target_session_id TEXT NOT NULL DEFAULT '',
    due_at TIMESTAMP,
    match_state TEXT NOT NULL DEFAULT '' CHECK (match_state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done', 'any', 'silent', 'blocked')),
    instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0 AND length(instruction) <= 1000),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fired', 'canceled', 'timed_out', 'satisfied')),
    created_by_session_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    fired_report_id TEXT NOT NULL DEFAULT '',
    target_kind TEXT NOT NULL DEFAULT 'worker' CHECK (target_kind IN ('worker', 'user', 'pr')),
    match_event TEXT NOT NULL DEFAULT '' CHECK (match_event IN ('', 'user_replied', 'question_answered', 'user_returned', 'addressed', 'review_requested', 'new_commits', 'ci_finished', 'closed')),
    fire_mode TEXT NOT NULL CHECK (fire_mode IN ('on_event', 'at_time', 'unless_event_by')),
    related_ref TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts BETWEEN 1 AND 10),
    pr_seen TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT '',
    created_turn_id TEXT NOT NULL DEFAULT '',
    fired_turn_id TEXT NOT NULL DEFAULT '',
    requested_by TEXT NOT NULL DEFAULT '' CHECK (requested_by IN ('', 'user', 'orchestrator')),
    CHECK (kind <> 'timer' OR due_at IS NOT NULL),
    CHECK (kind <> 'event_watch' OR target_kind IN ('user', 'pr') OR (match_state <> '' AND target_session_id <> '')),
    CHECK (target_kind <> 'user' OR (match_state = '' AND target_session_id = '' AND (kind = 'timer' OR match_event <> ''))),
    CHECK (target_kind <> 'pr' OR (kind = 'event_watch' AND match_state = '' AND target_session_id = '' AND match_event <> '' AND related_ref <> '')),
    CHECK (fire_mode <> 'unless_event_by' OR (due_at IS NOT NULL AND match_event <> '')),
    CHECK ((status = 'open') = (closed_at IS NULL))
);
INSERT INTO orchestrator_follow_ups_next (
    id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
    created_by_session_id, created_at, closed_at, fired_report_id, target_kind, match_event,
    fire_mode, related_ref, attempts, max_attempts, pr_seen, outcome, created_turn_id, fired_turn_id, requested_by
)
SELECT
    id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
    created_by_session_id, created_at, closed_at, fired_report_id, target_kind, match_event,
    fire_mode, related_ref, attempts, max_attempts, pr_seen, outcome, created_turn_id, fired_turn_id, requested_by
FROM orchestrator_follow_ups
WHERE match_event <> 'needs_user';
DROP TABLE orchestrator_follow_ups;
ALTER TABLE orchestrator_follow_ups_next RENAME TO orchestrator_follow_ups;
CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);
-- +goose StatementEnd
