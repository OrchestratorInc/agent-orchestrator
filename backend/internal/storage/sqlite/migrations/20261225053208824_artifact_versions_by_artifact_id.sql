-- +goose Up
-- +goose StatementBegin
-- Versions belong to an artifact, not to a path, so a rename moves only the
-- artifact's row and one artifact's history can leave its session.
--
-- Every path with versions gets an artifact first, so none is left behind.
INSERT INTO session_artifacts (id, session_id, path, created_at)
SELECT lower(substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) || '-' ||
             substr('89ab', 1 + (abs(random()) % 4), 1) || substr(h, 18, 3) || '-' || substr(h, 21, 12)),
       session_id, path, created_at
FROM (
    SELECT hex(randomblob(16)) AS h, v.session_id, v.path, MIN(v.created_at) AS created_at
    FROM session_artifact_versions AS v
    WHERE NOT EXISTS (
        SELECT 1 FROM session_artifacts AS a
        WHERE a.session_id = v.session_id AND a.path = v.path
    )
    GROUP BY v.session_id, v.path
);

CREATE TABLE session_artifact_versions_next (
    artifact_id   TEXT      NOT NULL REFERENCES session_artifacts(id) ON DELETE CASCADE,
    version       INTEGER   NOT NULL CHECK (version >= 1),
    sha256        TEXT      NOT NULL,
    size          INTEGER   NOT NULL CHECK (size >= 0),
    content_type  TEXT      NOT NULL,
    mtime         INTEGER   NOT NULL,
    created_at    TIMESTAMP NOT NULL,
    source        TEXT      NOT NULL DEFAULT 'agent' CHECK (source IN ('agent', 'user')),
    harness       TEXT      NOT NULL DEFAULT '',
    restored_from INTEGER   NOT NULL DEFAULT 0,
    PRIMARY KEY (artifact_id, version)
);

INSERT INTO session_artifact_versions_next (
    artifact_id, version, sha256, size, content_type, mtime, created_at, source, harness, restored_from
)
SELECT a.id, v.version, v.sha256, v.size, v.content_type, v.mtime, v.created_at, v.source, v.harness, v.restored_from
FROM session_artifact_versions AS v
JOIN session_artifacts AS a ON a.session_id = v.session_id AND a.path = v.path;

DROP TABLE session_artifact_versions;
ALTER TABLE session_artifact_versions_next RENAME TO session_artifact_versions;

CREATE INDEX idx_session_artifact_versions_sha
    ON session_artifact_versions(sha256);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE TABLE session_artifact_versions_previous (
    session_id    TEXT      NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    path          TEXT      NOT NULL,
    version       INTEGER   NOT NULL CHECK (version >= 1),
    sha256        TEXT      NOT NULL,
    size          INTEGER   NOT NULL CHECK (size >= 0),
    content_type  TEXT      NOT NULL,
    mtime         INTEGER   NOT NULL,
    created_at    TIMESTAMP NOT NULL,
    source        TEXT      NOT NULL DEFAULT 'agent' CHECK (source IN ('agent', 'user')),
    harness       TEXT      NOT NULL DEFAULT '',
    restored_from INTEGER   NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, path, version)
);

INSERT INTO session_artifact_versions_previous (
    session_id, path, version, sha256, size, content_type, mtime, created_at, source, harness, restored_from
)
SELECT a.session_id, a.path, v.version, v.sha256, v.size, v.content_type, v.mtime, v.created_at, v.source, v.harness, v.restored_from
FROM session_artifact_versions AS v
JOIN session_artifacts AS a ON a.id = v.artifact_id;

DROP TABLE session_artifact_versions;
ALTER TABLE session_artifact_versions_previous RENAME TO session_artifact_versions;

CREATE INDEX idx_session_artifact_versions_sha
    ON session_artifact_versions(session_id, sha256);
-- +goose StatementEnd
