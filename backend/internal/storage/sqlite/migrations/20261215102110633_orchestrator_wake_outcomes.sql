-- +goose Up
-- +goose StatementBegin
ALTER TABLE reports ADD COLUMN wake_key TEXT;

CREATE TABLE orchestrator_digest_items (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    wake_key TEXT NOT NULL DEFAULT '',
    wake_id TEXT,
    report_id TEXT NOT NULL DEFAULT '',
    follow_up_id TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL CHECK (length(trim(text)) > 0),
    created_at TIMESTAMP NOT NULL,
    delivered_at TIMESTAMP,
    delivered_in TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_orchestrator_digest_items_pending
    ON orchestrator_digest_items(project_id, delivered_at, created_at, id);
CREATE UNIQUE INDEX idx_orchestrator_digest_items_report
    ON orchestrator_digest_items(report_id) WHERE report_id <> '';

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
    CHECK (kind <> 'timer' OR due_at IS NOT NULL),
    CHECK (kind <> 'event_watch' OR target_kind = 'user' OR (match_state <> '' AND target_session_id <> '')),
    CHECK (target_kind <> 'user' OR (match_state = '' AND target_session_id = '' AND (kind = 'timer' OR match_event <> ''))),
    CHECK (fire_mode <> 'unless_event_by' OR (due_at IS NOT NULL AND match_event <> '')),
    CHECK ((status = 'open') = (closed_at IS NULL))
);
INSERT INTO orchestrator_follow_ups_next (
    id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
    created_by_session_id, created_at, closed_at, fired_report_id, fire_mode
)
SELECT id, project_id, kind, target_session_id, due_at, match_state, instruction, status,
       created_by_session_id, created_at, closed_at, fired_report_id,
       CASE WHEN kind = 'event_watch' THEN 'on_event' ELSE 'at_time' END
FROM orchestrator_follow_ups;
DROP TABLE orchestrator_follow_ups;
ALTER TABLE orchestrator_follow_ups_next RENAME TO orchestrator_follow_ups;
CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);

CREATE TABLE notifications_next (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    pr_url TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL CHECK (type IN (
        'needs_input', 'ready_to_merge', 'pr_merged', 'pr_closed_unmerged',
        'review_completed', 'review_changes_requested',
        'browser_approval', 'orchestrator_message'
    )),
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('read', 'unread')),
    created_at TIMESTAMP NOT NULL,
    resolved_at TIMESTAMP,
    dismissed_at TIMESTAMP,
    source_key TEXT NOT NULL DEFAULT ''
);
INSERT INTO notifications_next
SELECT id, session_id, project_id, pr_url, type, title, body, status,
       created_at, resolved_at, dismissed_at, source_key
FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_next RENAME TO notifications;
CREATE INDEX idx_notifications_status_history
    ON notifications(status, created_at DESC, id DESC);
CREATE INDEX idx_notifications_history
    ON notifications(created_at DESC, id DESC);
CREATE INDEX idx_notifications_unresolved
    ON notifications(resolved_at, created_at DESC, id DESC);
CREATE INDEX idx_notifications_live_history
    ON notifications(created_at DESC, id DESC) WHERE dismissed_at IS NULL;
CREATE UNIQUE INDEX idx_notifications_open_dedupe
    ON notifications(session_id, type, pr_url)
    WHERE source_key = '' AND (status = 'unread' OR resolved_at IS NULL);
CREATE UNIQUE INDEX idx_notifications_source_dedupe
    ON notifications(source_key) WHERE source_key <> '';
CREATE INDEX idx_notifications_session ON notifications(session_id);
CREATE INDEX idx_notifications_project ON notifications(project_id);
CREATE INDEX idx_notifications_pr_url ON notifications(pr_url);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DELETE FROM notifications WHERE type = 'orchestrator_message';
CREATE TABLE notifications_previous (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    pr_url TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL CHECK (type IN (
        'needs_input', 'ready_to_merge', 'pr_merged', 'pr_closed_unmerged',
        'review_completed', 'review_changes_requested',
        'browser_approval'
    )),
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('read', 'unread')),
    created_at TIMESTAMP NOT NULL,
    resolved_at TIMESTAMP,
    dismissed_at TIMESTAMP,
    source_key TEXT NOT NULL DEFAULT ''
);
INSERT INTO notifications_previous
SELECT id, session_id, project_id, pr_url, type, title, body, status,
       created_at, resolved_at, dismissed_at, source_key
FROM notifications;
DROP TABLE notifications;
ALTER TABLE notifications_previous RENAME TO notifications;
CREATE INDEX idx_notifications_status_history
    ON notifications(status, created_at DESC, id DESC);
CREATE INDEX idx_notifications_history
    ON notifications(created_at DESC, id DESC);
CREATE INDEX idx_notifications_unresolved
    ON notifications(resolved_at, created_at DESC, id DESC);
CREATE INDEX idx_notifications_live_history
    ON notifications(created_at DESC, id DESC) WHERE dismissed_at IS NULL;
CREATE UNIQUE INDEX idx_notifications_open_dedupe
    ON notifications(session_id, type, pr_url)
    WHERE source_key = '' AND (status = 'unread' OR resolved_at IS NULL);
CREATE UNIQUE INDEX idx_notifications_source_dedupe
    ON notifications(source_key) WHERE source_key <> '';
CREATE INDEX idx_notifications_session ON notifications(session_id);
CREATE INDEX idx_notifications_project ON notifications(project_id);
CREATE INDEX idx_notifications_pr_url ON notifications(pr_url);

CREATE TABLE orchestrator_follow_ups_previous (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('timer', 'event_watch', 'worker_reminder')),
    target_session_id TEXT NOT NULL DEFAULT '',
    due_at TIMESTAMP,
    match_state TEXT NOT NULL DEFAULT '' CHECK (match_state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done', 'any', 'silent')),
    instruction TEXT NOT NULL CHECK (length(trim(instruction)) > 0 AND length(instruction) <= 1000),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'fired', 'canceled', 'timed_out')),
    created_by_session_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    fired_report_id TEXT NOT NULL DEFAULT '',
    CHECK (kind <> 'timer' OR (due_at IS NOT NULL AND match_state = '')),
    CHECK (kind <> 'event_watch' OR (match_state <> '' AND target_session_id <> '')),
    CHECK ((status = 'open') = (closed_at IS NULL))
);
INSERT INTO orchestrator_follow_ups_previous
SELECT id, project_id, kind, target_session_id, due_at,
       CASE WHEN kind = 'timer' THEN '' ELSE match_state END,
       instruction, CASE WHEN status = 'satisfied' THEN 'fired' ELSE status END,
       created_by_session_id, created_at, closed_at, fired_report_id
FROM orchestrator_follow_ups
WHERE target_kind = 'worker';
DROP TABLE orchestrator_follow_ups;
ALTER TABLE orchestrator_follow_ups_previous RENAME TO orchestrator_follow_ups;
CREATE INDEX idx_orchestrator_follow_ups_open
    ON orchestrator_follow_ups(status, kind, due_at);
CREATE INDEX idx_orchestrator_follow_ups_project
    ON orchestrator_follow_ups(project_id, created_at, id);

DROP TABLE orchestrator_digest_items;
ALTER TABLE reports DROP COLUMN wake_key;
-- +goose StatementEnd
