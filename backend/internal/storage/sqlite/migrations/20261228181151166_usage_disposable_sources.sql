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

CREATE TABLE usage_disposable_retained_paths (
    artifact_path TEXT PRIMARY KEY,
    updated_at    TIMESTAMP NOT NULL
);

CREATE TABLE usage_disposable_retained_native_ids (
    harness           TEXT NOT NULL,
    native_session_id TEXT NOT NULL,
    updated_at        TIMESTAMP NOT NULL,
    PRIMARY KEY (harness, native_session_id)
);

-- +goose Down
DROP TABLE usage_disposable_retained_native_ids;
DROP TABLE usage_disposable_retained_paths;
DROP TABLE usage_disposable_sources;
