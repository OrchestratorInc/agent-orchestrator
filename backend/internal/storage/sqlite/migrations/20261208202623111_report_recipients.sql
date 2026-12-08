-- Reports go to a recipient, not a project. A recipient is 'project:<id>' for
-- a project's workers or 'bot:<id>' for a bot's workers, so a bot's workers
-- (which have no project) can report to the bot's home session. Delivery keys
-- every batch by recipient and never reads a project from a report.
--
-- SQLite cannot drop a column that a foreign key uses, so the table is
-- rebuilt. The project foreign key goes with project_id; a report still
-- cascades away with its worker session, and a project's or bot's sessions
-- cascade with it. Every existing row has a project, so it becomes a project
-- recipient. Dropping reports cascades into report_outputs, so the outputs are
-- kept in a temp table and put back, with the PR-created trigger dropped
-- meanwhile so the restore does not emit change_log events again.

-- +goose Up
-- +goose StatementBegin
CREATE TEMP TABLE report_outputs_saved (
    report_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    kind TEXT NOT NULL,
    reference TEXT NOT NULL,
    label TEXT NOT NULL
);
INSERT INTO report_outputs_saved (report_id, position, kind, reference, label)
SELECT report_id, position, kind, reference, label FROM report_outputs;

DROP TRIGGER IF EXISTS report_outputs_pr_created_cdc;
DROP INDEX IF EXISTS idx_reports_project_delivery;
DROP INDEX IF EXISTS idx_reports_session;
DROP INDEX IF EXISTS idx_reports_delivery;

CREATE TABLE reports_by_recipient (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    recipient TEXT NOT NULL CHECK (recipient GLOB 'project:?*' OR recipient GLOB 'bot:?*'),
    state TEXT NOT NULL DEFAULT '' CHECK (state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done')),
    note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
    message TEXT NOT NULL DEFAULT '' CHECK (length(message) <= 1000),
    created_at TIMESTAMP NOT NULL,
    delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'claimed', 'acknowledged', 'failed', 'abandoned')),
    available_at TIMESTAMP NOT NULL,
    settlement_deadline TIMESTAMP,
    repeat_count INTEGER NOT NULL DEFAULT 1 CHECK (repeat_count >= 1),
    claim_token TEXT NOT NULL DEFAULT '',
    claimed_at TIMESTAMP,
    delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
    acknowledged_at TIMESTAMP,
    last_error TEXT NOT NULL DEFAULT '',
    delivery_batch_id TEXT NOT NULL DEFAULT '',
    unacknowledged_attempts INTEGER NOT NULL DEFAULT 0 CHECK (unacknowledged_attempts >= 0),
    CHECK (message = '' OR (state = '' AND note = '')),
    CHECK ((state = '' AND note = '') OR (state <> '' AND length(trim(note)) > 0)),
    CHECK ((state = 'done' AND settlement_deadline IS NOT NULL) OR (state <> 'done' AND settlement_deadline IS NULL)),
    CHECK (
        (delivery_state = 'pending' AND claim_token = '' AND claimed_at IS NULL AND acknowledged_at IS NULL)
        OR (delivery_state = 'claimed' AND claim_token <> '' AND claimed_at IS NOT NULL AND acknowledged_at IS NULL)
        OR (delivery_state = 'acknowledged' AND claim_token <> '' AND claimed_at IS NOT NULL AND acknowledged_at IS NOT NULL)
        OR (delivery_state IN ('failed', 'abandoned') AND claim_token = '' AND claimed_at IS NULL AND acknowledged_at IS NULL)
    )
);

INSERT INTO reports_by_recipient (
    id, session_id, recipient, state, note, message, created_at, delivery_state,
    available_at, settlement_deadline, repeat_count, claim_token, claimed_at,
    delivery_attempts, acknowledged_at, last_error, delivery_batch_id,
    unacknowledged_attempts
)
SELECT
    id, session_id, 'project:' || project_id, state, note, message, created_at, delivery_state,
    available_at, settlement_deadline, repeat_count, claim_token, claimed_at,
    delivery_attempts, acknowledged_at, last_error, delivery_batch_id,
    unacknowledged_attempts
FROM reports;

DROP TABLE reports;
ALTER TABLE reports_by_recipient RENAME TO reports;

INSERT INTO report_outputs (report_id, position, kind, reference, label)
SELECT report_id, position, kind, reference, label FROM report_outputs_saved;
DROP TABLE report_outputs_saved;

CREATE INDEX idx_reports_delivery
    ON reports(delivery_state, available_at, created_at, id);
CREATE INDEX idx_reports_session
    ON reports(session_id, created_at, id);
CREATE INDEX idx_reports_recipient_delivery
    ON reports(recipient, delivery_state, created_at, id);

-- The change_log row names the worker's project, which a bot's worker does
-- not have.
CREATE TRIGGER report_outputs_pr_created_cdc
AFTER INSERT ON report_outputs
WHEN NEW.kind = 'pr_created'
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT s.project_id, r.session_id, 'session_updated', json_object('id', r.session_id), r.created_at
    FROM reports r JOIN sessions s ON s.id = r.session_id
    WHERE r.id = NEW.report_id;
END;
-- +goose StatementEnd

-- +goose Down
-- Refuse a rollback while a bot report exists: it has no project to restore.
-- +goose StatementBegin
CREATE TEMP TABLE report_recipients_down_guard (valid INTEGER NOT NULL CHECK (valid = 1));
INSERT INTO report_recipients_down_guard (valid)
SELECT CASE WHEN EXISTS (SELECT 1 FROM reports WHERE recipient NOT GLOB 'project:?*') THEN 0 ELSE 1 END;
DROP TABLE report_recipients_down_guard;

CREATE TEMP TABLE report_outputs_saved (
    report_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    kind TEXT NOT NULL,
    reference TEXT NOT NULL,
    label TEXT NOT NULL
);
INSERT INTO report_outputs_saved (report_id, position, kind, reference, label)
SELECT report_id, position, kind, reference, label FROM report_outputs;

DROP TRIGGER IF EXISTS report_outputs_pr_created_cdc;
DROP INDEX IF EXISTS idx_reports_recipient_delivery;
DROP INDEX IF EXISTS idx_reports_session;
DROP INDEX IF EXISTS idx_reports_delivery;

CREATE TABLE reports_by_project (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    state TEXT NOT NULL DEFAULT '' CHECK (state IN ('', 'checkpoint', 'needs_input', 'stuck', 'done')),
    note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
    message TEXT NOT NULL DEFAULT '' CHECK (length(message) <= 1000),
    created_at TIMESTAMP NOT NULL,
    delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'claimed', 'acknowledged', 'failed', 'abandoned')),
    available_at TIMESTAMP NOT NULL,
    settlement_deadline TIMESTAMP,
    repeat_count INTEGER NOT NULL DEFAULT 1 CHECK (repeat_count >= 1),
    claim_token TEXT NOT NULL DEFAULT '',
    claimed_at TIMESTAMP,
    delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
    acknowledged_at TIMESTAMP,
    last_error TEXT NOT NULL DEFAULT '',
    delivery_batch_id TEXT NOT NULL DEFAULT '',
    unacknowledged_attempts INTEGER NOT NULL DEFAULT 0 CHECK (unacknowledged_attempts >= 0),
    CHECK (message = '' OR (state = '' AND note = '')),
    CHECK ((state = '' AND note = '') OR (state <> '' AND length(trim(note)) > 0)),
    CHECK ((state = 'done' AND settlement_deadline IS NOT NULL) OR (state <> 'done' AND settlement_deadline IS NULL)),
    CHECK (
        (delivery_state = 'pending' AND claim_token = '' AND claimed_at IS NULL AND acknowledged_at IS NULL)
        OR (delivery_state = 'claimed' AND claim_token <> '' AND claimed_at IS NOT NULL AND acknowledged_at IS NULL)
        OR (delivery_state = 'acknowledged' AND claim_token <> '' AND claimed_at IS NOT NULL AND acknowledged_at IS NOT NULL)
        OR (delivery_state IN ('failed', 'abandoned') AND claim_token = '' AND claimed_at IS NULL AND acknowledged_at IS NULL)
    )
);

INSERT INTO reports_by_project (
    id, session_id, project_id, state, note, message, created_at, delivery_state,
    available_at, settlement_deadline, repeat_count, claim_token, claimed_at,
    delivery_attempts, acknowledged_at, last_error, delivery_batch_id,
    unacknowledged_attempts
)
SELECT
    id, session_id, substr(recipient, length('project:') + 1), state, note, message, created_at, delivery_state,
    available_at, settlement_deadline, repeat_count, claim_token, claimed_at,
    delivery_attempts, acknowledged_at, last_error, delivery_batch_id,
    unacknowledged_attempts
FROM reports;

DROP TABLE reports;
ALTER TABLE reports_by_project RENAME TO reports;

INSERT INTO report_outputs (report_id, position, kind, reference, label)
SELECT report_id, position, kind, reference, label FROM report_outputs_saved;
DROP TABLE report_outputs_saved;

CREATE INDEX idx_reports_delivery
    ON reports(delivery_state, available_at, created_at, id);
CREATE INDEX idx_reports_session
    ON reports(session_id, created_at, id);
CREATE INDEX idx_reports_project_delivery
    ON reports(project_id, delivery_state, created_at, id);

CREATE TRIGGER report_outputs_pr_created_cdc
AFTER INSERT ON report_outputs
WHEN NEW.kind = 'pr_created'
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    SELECT r.project_id, r.session_id, 'session_updated', json_object('id', r.session_id), r.created_at
    FROM reports r WHERE r.id = NEW.report_id;
END;
-- +goose StatementEnd
