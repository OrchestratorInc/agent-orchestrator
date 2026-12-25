-- name: UpsertProject :exec
INSERT INTO projects (id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind, root_managed)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
    path = excluded.path,
    repo_origin_url = excluded.repo_origin_url,
    display_name = excluded.display_name,
    archived_at = excluded.archived_at,
    config = excluded.config,
    kind = excluded.kind,
    root_managed = CASE WHEN projects.path = excluded.path
        THEN MAX(projects.root_managed, excluded.root_managed)
        ELSE excluded.root_managed END;

-- name: UpsertImportedProject :exec
INSERT INTO projects (id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind, root_managed)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
    path = excluded.path,
    repo_origin_url = excluded.repo_origin_url,
    display_name = excluded.display_name,
    registered_at = excluded.registered_at,
    archived_at = excluded.archived_at,
    config = excluded.config,
    kind = excluded.kind,
    root_managed = CASE WHEN projects.path = excluded.path
        THEN MAX(projects.root_managed, excluded.root_managed)
        ELSE excluded.root_managed END;

-- name: GetProject :one
SELECT id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind, root_managed, orchestrator_id, identity_revision, default_color
FROM projects WHERE id = ?;

-- name: ListProjects :many
SELECT id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind, root_managed, orchestrator_id, identity_revision, default_color
FROM projects WHERE archived_at IS NULL ORDER BY id;

-- A data dir an older AO migrated, read without migrating it, has no default_color yet.
-- name: ListProjectsBeforeDefaultColor :many
SELECT id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind, root_managed, orchestrator_id, identity_revision, CAST('' AS TEXT) AS default_color
FROM projects WHERE archived_at IS NULL ORDER BY id;

-- Archived projects keep their session prefix: their old branches and
-- worktrees were named after it, so a new project must not reuse it.
-- name: ListArchivedProjects :many
SELECT id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind, root_managed, orchestrator_id, identity_revision, default_color
FROM projects WHERE archived_at IS NOT NULL ORDER BY id;

-- name: CountProjectsIncludingArchived :one
SELECT COUNT(*) FROM projects;

-- name: FindProjectByPath :one
SELECT id, path, repo_origin_url, display_name, registered_at, archived_at, config, kind, root_managed, orchestrator_id, identity_revision, default_color
FROM projects WHERE path = ? AND archived_at IS NULL;

-- name: UpdateProjectSettings :execrows
UPDATE projects
SET display_name = ?, config = ?
WHERE id = ? AND archived_at IS NULL;

-- name: ArchiveProject :execrows
UPDATE projects SET archived_at = ? WHERE id = ? AND archived_at IS NULL;

-- name: PinProjectSessionPermissions :exec
UPDATE sessions SET session_permissions = sqlc.arg(permissions)
WHERE project_id = sqlc.arg(project_id) AND kind = sqlc.arg(kind)
  AND LENGTH(session_permissions) = 0;

-- name: SetProjectOwnedRoot :execrows
UPDATE projects SET path = sqlc.arg(path), kind = sqlc.arg(kind), root_managed = 1
WHERE id = sqlc.arg(id) AND archived_at IS NULL;

-- name: SetProjectConfig :execrows
UPDATE projects SET config = ? WHERE id = ? AND archived_at IS NULL;

-- name: SetProjectOrchestratorIDIfUnset :execrows
UPDATE projects SET orchestrator_id = sqlc.arg(orchestrator_id)
WHERE id = sqlc.arg(id) AND orchestrator_id = '';

-- name: BumpProjectIdentityRevision :execrows
UPDATE projects SET identity_revision = identity_revision + 1 WHERE id = ?;

-- name: SetProjectDefaultColorIfUnset :exec
UPDATE projects SET default_color = sqlc.arg(default_color)
WHERE id = sqlc.arg(id) AND default_color = '';
