-- +goose Up
-- +goose StatementBegin
-- An artifact can outlive its session. folder is the artifact directory it is
-- in, named after the session that made it, and never changes; session_id is
-- NULL once that session is deleted with its artifacts kept, and then
-- kept_artifact_sessions has a row for the folder.
CREATE TABLE session_artifacts_next (
    id              TEXT      NOT NULL PRIMARY KEY,
    session_id      TEXT      REFERENCES sessions(id) ON DELETE CASCADE,
    folder          TEXT      NOT NULL,
    path            TEXT      NOT NULL,
    registered_at   TIMESTAMP,
    file_dev        INTEGER   NOT NULL DEFAULT 0,
    file_ino        INTEGER   NOT NULL DEFAULT 0,
    file_birth      INTEGER   NOT NULL DEFAULT 0,
    file_generation INTEGER   NOT NULL DEFAULT 0,
    file_mtime      INTEGER   NOT NULL DEFAULT 0,
    previous_paths  TEXT      NOT NULL DEFAULT '[]',
    created_at      TIMESTAMP NOT NULL,
    UNIQUE (folder, path)
);

INSERT INTO session_artifacts_next (
    id, session_id, folder, path, registered_at, file_dev, file_ino, file_birth, file_generation, file_mtime, previous_paths, created_at
)
SELECT id, session_id, session_id, path, registered_at, file_dev, file_ino, file_birth, file_generation, file_mtime, previous_paths, created_at
FROM session_artifacts;

-- A kept row whose session still exists is left from a delete that failed.
INSERT INTO session_artifacts_next (id, session_id, folder, path, registered_at, previous_paths, created_at)
SELECT k.id, NULL, k.session_id, k.path, k.registered_at, k.previous_paths, k.created_at
FROM kept_artifacts AS k
WHERE NOT EXISTS (SELECT 1 FROM sessions AS s WHERE s.id = k.session_id);

CREATE TABLE session_artifact_versions_next (
    artifact_id   TEXT      NOT NULL REFERENCES session_artifacts_next(id) ON DELETE CASCADE,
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
SELECT artifact_id, version, sha256, size, content_type, mtime, created_at, source, harness, restored_from
FROM session_artifact_versions;

-- Versions first: dropping the artifacts deletes the versions that point at them.
DROP TABLE session_artifact_versions;
DROP TABLE session_artifacts;
DROP TABLE kept_artifacts;
ALTER TABLE session_artifacts_next RENAME TO session_artifacts;
ALTER TABLE session_artifact_versions_next RENAME TO session_artifact_versions;

CREATE INDEX idx_session_artifacts_session
    ON session_artifacts(session_id);
CREATE INDEX idx_session_artifact_versions_sha
    ON session_artifact_versions(sha256);
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE TABLE kept_artifacts (
    id             TEXT      NOT NULL PRIMARY KEY,
    session_id     TEXT      NOT NULL REFERENCES kept_artifact_sessions(session_id) ON DELETE CASCADE,
    path           TEXT      NOT NULL,
    registered_at  TIMESTAMP,
    previous_paths TEXT      NOT NULL DEFAULT '[]',
    created_at     TIMESTAMP NOT NULL,
    UNIQUE (session_id, path)
);

INSERT INTO kept_artifacts (id, session_id, path, registered_at, previous_paths, created_at)
SELECT a.id, a.folder, a.path, a.registered_at, a.previous_paths, a.created_at
FROM session_artifacts AS a
JOIN kept_artifact_sessions AS k ON k.session_id = a.folder
WHERE a.session_id IS NULL;

CREATE TABLE session_artifacts_previous (
    id             TEXT      NOT NULL PRIMARY KEY,
    session_id     TEXT      NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    path           TEXT      NOT NULL,
    registered_at  TIMESTAMP,
    file_dev       INTEGER   NOT NULL DEFAULT 0,
    file_ino       INTEGER   NOT NULL DEFAULT 0,
    file_birth     INTEGER   NOT NULL DEFAULT 0,
    file_generation INTEGER  NOT NULL DEFAULT 0,
    file_mtime     INTEGER   NOT NULL DEFAULT 0,
    previous_paths TEXT      NOT NULL DEFAULT '[]',
    created_at     TIMESTAMP NOT NULL,
    UNIQUE (session_id, path)
);

INSERT INTO session_artifacts_previous (
    id, session_id, path, registered_at, file_dev, file_ino, file_birth, file_generation, file_mtime, previous_paths, created_at
)
SELECT id, session_id, path, registered_at, file_dev, file_ino, file_birth, file_generation, file_mtime, previous_paths, created_at
FROM session_artifacts
WHERE session_id IS NOT NULL;

CREATE TABLE session_artifact_versions_previous (
    artifact_id   TEXT      NOT NULL REFERENCES session_artifacts_previous(id) ON DELETE CASCADE,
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

INSERT INTO session_artifact_versions_previous (
    artifact_id, version, sha256, size, content_type, mtime, created_at, source, harness, restored_from
)
SELECT v.artifact_id, v.version, v.sha256, v.size, v.content_type, v.mtime, v.created_at, v.source, v.harness, v.restored_from
FROM session_artifact_versions AS v
JOIN session_artifacts_previous AS a ON a.id = v.artifact_id;

DROP TABLE session_artifact_versions;
DROP TABLE session_artifacts;
ALTER TABLE session_artifacts_previous RENAME TO session_artifacts;
ALTER TABLE session_artifact_versions_previous RENAME TO session_artifact_versions;

CREATE INDEX idx_session_artifact_versions_sha
    ON session_artifact_versions(sha256);
-- +goose StatementEnd
