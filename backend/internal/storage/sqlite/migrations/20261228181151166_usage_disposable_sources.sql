-- +goose Up
CREATE TABLE usage_disposable_sources (
    source_id     INTEGER PRIMARY KEY REFERENCES usage_sources (id) ON DELETE CASCADE,
    had_conflict  INTEGER NOT NULL DEFAULT 0 CHECK (had_conflict IN (0, 1)),
    cleanup_state TEXT NOT NULL DEFAULT 'pending' CHECK (cleanup_state IN ('pending', 'retained', 'deleted')),
    updated_at    TIMESTAMP NOT NULL
);

CREATE INDEX idx_usage_disposable_sources_pending
    ON usage_disposable_sources (source_id)
    WHERE cleanup_state = 'pending' AND had_conflict = 0;

-- +goose Down
DROP TABLE usage_disposable_sources;
