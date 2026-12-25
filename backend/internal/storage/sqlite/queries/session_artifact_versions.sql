-- name: ListLatestSessionArtifactVersions :many
SELECT sqlc.embed(v), a.path FROM session_artifact_versions AS v
JOIN session_artifacts AS a ON a.id = v.artifact_id
WHERE a.folder = sqlc.arg(session_id)
  AND v.version = (
      SELECT MAX(m.version) FROM session_artifact_versions AS m
      WHERE m.artifact_id = v.artifact_id
  )
ORDER BY a.path;

-- name: ListSessionArtifactVersions :many
SELECT v.* FROM session_artifact_versions AS v
JOIN session_artifacts AS a ON a.id = v.artifact_id
WHERE a.folder = sqlc.arg(session_id) AND a.path = sqlc.arg(path)
ORDER BY v.version DESC;

-- name: NextSessionArtifactVersion :one
SELECT CAST(COALESCE(MAX(version), 0) + 1 AS INTEGER) AS next_version
FROM session_artifact_versions
WHERE artifact_id = sqlc.arg(artifact_id);

-- name: InsertSessionArtifactVersion :one
INSERT INTO session_artifact_versions (
    artifact_id, version, sha256, size, content_type, mtime, created_at, source, harness, restored_from
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING *;

-- name: DeleteSessionArtifactVersionsBelow :many
DELETE FROM session_artifact_versions
WHERE artifact_id = sqlc.arg(artifact_id) AND version < sqlc.arg(min_version)
RETURNING sha256;

-- name: DeleteSessionArtifactPathVersions :many
DELETE FROM session_artifact_versions
WHERE artifact_id = (
    SELECT a.id FROM session_artifacts AS a
    WHERE a.folder = sqlc.arg(session_id) AND a.path = sqlc.arg(path)
)
RETURNING sha256;

-- name: CountSessionArtifactVersionsBySHA :one
SELECT COUNT(*) FROM session_artifact_versions AS v
JOIN session_artifacts AS a ON a.id = v.artifact_id
WHERE a.folder = sqlc.arg(session_id) AND v.sha256 = sqlc.arg(sha256);

-- name: DeleteKeptArtifactVersionsExcept :exec
-- Leaves only the newest version of each artifact in artifact_ids, a JSON array.
DELETE FROM session_artifact_versions
WHERE artifact_id IN (SELECT a.id FROM session_artifacts AS a WHERE a.folder = sqlc.arg(session_id))
  AND (artifact_id NOT IN (SELECT CAST(j.value AS TEXT) FROM json_each(CAST(sqlc.arg(artifact_ids) AS TEXT)) AS j)
    OR version < (
        SELECT MAX(m.version) FROM session_artifact_versions AS m
        WHERE m.artifact_id = session_artifact_versions.artifact_id
    ));
