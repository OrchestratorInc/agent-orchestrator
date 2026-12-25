-- name: ListSessionFolders :many
SELECT f.id, f.project_id, f.name, f.created_by, f.created_at
FROM session_folders AS f
JOIN projects AS p ON p.id = f.project_id AND p.archived_at IS NULL
WHERE CAST(sqlc.arg(project_id) AS TEXT) = '' OR f.project_id = CAST(sqlc.arg(project_id) AS TEXT)
ORDER BY f.project_id, f.created_at, f.id;

-- name: ListSessionFolderMembers :many
SELECT m.folder_id, m.session_id
FROM session_folder_members AS m
JOIN session_folders AS f ON f.id = m.folder_id
WHERE CAST(sqlc.arg(project_id) AS TEXT) = '' OR f.project_id = CAST(sqlc.arg(project_id) AS TEXT)
ORDER BY m.session_id;

-- name: InsertSessionFolder :execrows
INSERT INTO session_folders (id, project_id, name, created_by, created_at)
VALUES (sqlc.arg(id), sqlc.arg(project_id), sqlc.arg(name), sqlc.arg(created_by), sqlc.arg(created_at))
ON CONFLICT (project_id, name) DO NOTHING;

-- name: GetSessionFolderIDByName :one
SELECT id FROM session_folders
WHERE project_id = sqlc.arg(project_id) AND name = sqlc.arg(name);

-- name: RenameSessionFolder :execrows
UPDATE session_folders SET name = sqlc.arg(name)
WHERE id = sqlc.arg(id) AND project_id = sqlc.arg(project_id);

-- name: DeleteSessionFolder :execrows
DELETE FROM session_folders
WHERE id = sqlc.arg(id) AND project_id = sqlc.arg(project_id);

-- name: PutSessionInFolder :exec
INSERT INTO session_folder_members (session_id, folder_id)
VALUES (sqlc.arg(session_id), sqlc.arg(folder_id))
ON CONFLICT (session_id) DO UPDATE SET folder_id = excluded.folder_id;

-- name: TakeSessionOutOfFolder :exec
DELETE FROM session_folder_members WHERE session_id = sqlc.arg(session_id);

-- name: IsListedInProject :one
-- A project lists its own workers, except those another project's orchestrator
-- started: that orchestrator's project lists them.
SELECT EXISTS (
    SELECT 1 FROM sessions AS s
    LEFT JOIN sessions AS o ON o.id = s.parent_session_id AND o.kind = 'orchestrator'
    WHERE s.id = sqlc.arg(session_id) AND s.kind = 'worker'
      AND COALESCE(o.project_id, s.project_id) = CAST(sqlc.arg(project_id) AS TEXT)
);

-- name: IsSessionFolderInProject :one
SELECT EXISTS (
    SELECT 1 FROM session_folders WHERE id = sqlc.arg(id) AND project_id = sqlc.arg(project_id)
);
