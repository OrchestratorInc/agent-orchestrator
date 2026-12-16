-- +goose Up
-- +goose StatementBegin
CREATE TABLE orchestrator_subscriptions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    connector TEXT NOT NULL CHECK (length(trim(connector)) > 0),
    delivery TEXT NOT NULL DEFAULT 'poll' CHECK (delivery IN ('poll', 'push')),
    target_kind TEXT NOT NULL CHECK (target_kind IN ('query', 'item')),
    target TEXT NOT NULL CHECK (length(trim(target)) > 0 AND length(target) <= 1000),
    changes TEXT NOT NULL DEFAULT '[]',
    poll_interval_seconds INTEGER,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'error', 'canceled')),
    last_polled_at TIMESTAMP,
    last_error TEXT NOT NULL DEFAULT '',
    baseline_done INTEGER NOT NULL DEFAULT 0 CHECK (baseline_done IN (0, 1)),
    created_by TEXT NOT NULL DEFAULT 'orchestrator' CHECK (created_by IN ('orchestrator', 'user')),
    created_by_session_id TEXT NOT NULL DEFAULT '',
    objective_id TEXT,
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    CHECK ((status = 'canceled') = (closed_at IS NOT NULL))
);
CREATE UNIQUE INDEX idx_orchestrator_subscriptions_target
    ON orchestrator_subscriptions(project_id, connector, target_kind, target) WHERE status <> 'canceled';
CREATE INDEX idx_orchestrator_subscriptions_project
    ON orchestrator_subscriptions(project_id, status, created_at, id);

-- subscription_id is a subscription id, or the id of an external watch that tracks its subject itself.
CREATE TABLE orchestrator_subscription_items (
    subscription_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    snapshot TEXT NOT NULL DEFAULT '{}',
    in_query INTEGER NOT NULL DEFAULT 1 CHECK (in_query IN (0, 1)),
    first_seen_at TIMESTAMP NOT NULL,
    last_seen_at TIMESTAMP NOT NULL,
    PRIMARY KEY (subscription_id, subject)
);
CREATE INDEX idx_orchestrator_subscription_items_subject
    ON orchestrator_subscription_items(subject);

CREATE TABLE orchestrator_external_events (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source TEXT NOT NULL DEFAULT 'external' CHECK (source = 'external'),
    adapter TEXT NOT NULL DEFAULT 'poll' CHECK (adapter IN ('poll', 'push')),
    connector TEXT NOT NULL,
    subscription_id TEXT REFERENCES orchestrator_subscriptions(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    subject TEXT NOT NULL,
    about_viewer INTEGER NOT NULL DEFAULT 0 CHECK (about_viewer IN (0, 1)),
    session_id TEXT,
    owner_handles INTEGER NOT NULL DEFAULT 0 CHECK (owner_handles IN (0, 1)),
    ends_subject TEXT NOT NULL DEFAULT '',
    dedupe_key TEXT NOT NULL,
    summary TEXT NOT NULL CHECK (length(summary) <= 300),
    payload TEXT NOT NULL DEFAULT '{}' CHECK (length(payload) <= 8192),
    occurred_at TIMESTAMP NOT NULL,
    received_at TIMESTAMP NOT NULL,
    catch_up INTEGER NOT NULL DEFAULT 0 CHECK (catch_up IN (0, 1)),
    filter_decision TEXT CHECK (filter_decision IS NULL OR filter_decision IN ('wake', 'ride_along', 'hold')),
    filter_reason TEXT NOT NULL DEFAULT '',
    available_at TIMESTAMP NOT NULL,
    delivered_at TIMESTAMP,
    retired_at TIMESTAMP,
    wake_key TEXT
);
CREATE UNIQUE INDEX idx_orchestrator_external_events_dedupe
    ON orchestrator_external_events(project_id, dedupe_key);
CREATE INDEX idx_orchestrator_external_events_pending
    ON orchestrator_external_events(project_id, delivered_at, retired_at, available_at);
CREATE INDEX idx_orchestrator_external_events_subscription
    ON orchestrator_external_events(subscription_id, received_at);
CREATE INDEX idx_orchestrator_external_events_retention
    ON orchestrator_external_events(project_id, received_at, id);

CREATE TABLE orchestrator_follow_ups_next (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'event_watch', 'worker_reminder')),
    target_session_id TEXT NOT NULL DEFAULT '',
    due_at TIMESTAMP,
    match_state TEXT NOT NULL DEFAULT '' CHECK (match_state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done', 'any', 'silent')),
    instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0 AND length(instruction) <= 1000),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fired', 'canceled', 'timed_out', 'satisfied')),
    created_by_session_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    fired_report_id TEXT NOT NULL DEFAULT '',
    target_kind TEXT NOT NULL DEFAULT 'worker' CHECK (target_kind IN ('worker', 'user')),
    match_event TEXT NOT NULL DEFAULT '' CHECK (match_event IN ('', 'user_replied', 'question_answered', 'user_returned')),
    fire_mode TEXT NOT NULL CHECK (fire_mode IN ('on_event', 'at_time', 'unless_event_by')),
    related_ref TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts BETWEEN 1 AND 10),
    match_source TEXT NOT NULL DEFAULT 'worker_report' CHECK (match_source IN ('worker_report', 'external')),
    match_kind TEXT NOT NULL DEFAULT '',
    match_subject TEXT NOT NULL DEFAULT '',
    fired_event_id TEXT NOT NULL DEFAULT '',
    closed_reason TEXT NOT NULL DEFAULT '',
    CHECK (kind <> 'timer' OR due_at IS NOT NULL),
    CHECK (kind <> 'event_watch' OR target_kind = 'user'
        OR (match_source = 'worker_report' AND match_state <> '' AND target_session_id <> '')
        OR (match_source = 'external' AND match_subject <> '' AND match_kind <> '' AND target_session_id = '')),
    CHECK (match_source = 'worker_report' OR (kind = 'event_watch' AND target_kind = 'worker')),
    CHECK (target_kind <> 'user' OR (match_state = '' AND target_session_id = '' AND (kind = 'timer' OR match_event <> ''))),
    CHECK (fire_mode <> 'unless_event_by' OR (due_at IS NOT NULL AND match_event <> '')),
    CHECK ((status = 'open') = (closed_at IS NULL))
);
INSERT INTO orchestrator_follow_ups_next (
    id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
    created_by_session_id, created_at, closed_at, fired_report_id, target_kind, match_event,
    fire_mode, related_ref, attempts, max_attempts
)
SELECT id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
       created_by_session_id, created_at, closed_at, fired_report_id, target_kind, match_event,
       fire_mode, related_ref, attempts, max_attempts
FROM orchestrator_follow_ups;
DROP TABLE orchestrator_follow_ups;
ALTER TABLE orchestrator_follow_ups_next RENAME TO orchestrator_follow_ups;
CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);
CREATE INDEX idx_orchestrator_follow_ups_subject
    ON orchestrator_follow_ups(project_id, match_subject) WHERE match_source = 'external' AND status = 'open';
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE TABLE orchestrator_follow_ups_previous (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'event_watch', 'worker_reminder')),
    target_session_id TEXT NOT NULL DEFAULT '',
    due_at TIMESTAMP,
    match_state TEXT NOT NULL DEFAULT '' CHECK (match_state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done', 'any', 'silent')),
    instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0 AND length(instruction) <= 1000),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fired', 'canceled', 'timed_out', 'satisfied')),
    created_by_session_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    fired_report_id TEXT NOT NULL DEFAULT '',
    target_kind TEXT NOT NULL DEFAULT 'worker' CHECK (target_kind IN ('worker', 'user')),
    match_event TEXT NOT NULL DEFAULT '' CHECK (match_event IN ('', 'user_replied', 'question_answered', 'user_returned')),
    fire_mode TEXT NOT NULL CHECK (fire_mode IN ('on_event', 'at_time', 'unless_event_by')),
    related_ref TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts BETWEEN 1 AND 10),
    CHECK (kind <> 'timer' OR due_at IS NOT NULL),
    CHECK (kind <> 'event_watch' OR target_kind = 'user' OR (match_state <> '' AND target_session_id <> '')),
    CHECK (target_kind <> 'user' OR (match_state = '' AND target_session_id = '' AND (kind = 'timer' OR match_event <> ''))),
    CHECK (fire_mode <> 'unless_event_by' OR (due_at IS NOT NULL AND match_event <> '')),
    CHECK ((status = 'open') = (closed_at IS NULL))
);
INSERT INTO orchestrator_follow_ups_previous
SELECT id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
       created_by_session_id, created_at, closed_at, fired_report_id, target_kind, match_event,
       fire_mode, related_ref, attempts, max_attempts
FROM orchestrator_follow_ups
WHERE match_source = 'worker_report';
DROP TABLE orchestrator_follow_ups;
ALTER TABLE orchestrator_follow_ups_previous RENAME TO orchestrator_follow_ups;
CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);

DROP TABLE orchestrator_external_events;
DROP TABLE orchestrator_subscription_items;
DROP TABLE orchestrator_subscriptions;
-- +goose StatementEnd
