-- +goose Up
-- +goose StatementBegin
CREATE TABLE orchestrator_findings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    kinds TEXT NOT NULL CHECK (json_valid(kinds)),
    title TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low')),
    url TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL DEFAULT '',
    facts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(facts)),
    status TEXT NOT NULL CHECK (status IN ('open', 'held', 'accepted', 'dismissed', 'done')),
    held_reason TEXT NOT NULL DEFAULT '' CHECK (held_reason IN ('', 'daily_limit', 'open_limit', 'observed')),
    worker_session_id TEXT NOT NULL DEFAULT '',
    first_seen_at TIMESTAMP NOT NULL,
    last_seen_at TIMESTAMP NOT NULL,
    times_seen INTEGER NOT NULL DEFAULT 1,
    proposed_at TIMESTAMP,
    closed_at TIMESTAMP,
    closed_by TEXT NOT NULL DEFAULT '',
    closed_reason TEXT NOT NULL DEFAULT '',
    UNIQUE (project_id, fingerprint),
    CHECK ((status = 'held') = (held_reason <> '')),
    CHECK (status NOT IN ('dismissed', 'done') OR closed_at IS NOT NULL)
);

CREATE TABLE orchestrator_finding_kinds (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('propose', 'observe')),
    dismissals INTEGER NOT NULL DEFAULT 0,
    changed_at TIMESTAMP NOT NULL,
    PRIMARY KEY (project_id, kind)
);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TABLE orchestrator_finding_kinds;
DROP TABLE orchestrator_findings;
-- +goose StatementEnd
