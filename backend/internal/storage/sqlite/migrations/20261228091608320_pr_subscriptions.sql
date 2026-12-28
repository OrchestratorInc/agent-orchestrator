-- +goose Up
CREATE TABLE pr_subscriptions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    pr_url TEXT NOT NULL,
    pr_number INTEGER NOT NULL DEFAULT 0,
    events_json TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    head_sha TEXT NOT NULL DEFAULT '',
    baseline_json TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'fired', 'canceled')),
    fired_event TEXT NOT NULL DEFAULT '',
    fired_summary TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL,
    closed_at TIMESTAMP,
    CHECK ((status = 'active') = (closed_at IS NULL))
);

CREATE INDEX idx_pr_subscriptions_session_status ON pr_subscriptions(session_id, status);
CREATE INDEX idx_pr_subscriptions_pr_status ON pr_subscriptions(pr_url, status);

-- +goose Down
DROP TABLE IF EXISTS pr_subscriptions;
