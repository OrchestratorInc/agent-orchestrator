-- name: DeleteScannedWorkspaceReposByProject :exec
DELETE FROM workspace_repos WHERE project_id = ? AND origin = 'scan';

-- name: DeleteWorkspaceReposByProject :exec
DELETE FROM workspace_repos WHERE project_id = ?;

-- name: DeleteAddedWorkspaceRepo :execrows
DELETE FROM workspace_repos WHERE project_id = ? AND name = ? AND origin = 'added';

-- name: UpdateWorkspaceRepoSetup :execrows
UPDATE workspace_repos SET setup = sqlc.arg(setup)
WHERE project_id = sqlc.arg(project_id) AND name = sqlc.arg(name);

-- name: UpsertWorkspaceRepo :exec
-- A scanned row never replaces an added row of the same name.
INSERT INTO workspace_repos (project_id, name, relative_path, repo_origin_url, default_branch, registered_at, git_status, source_path, setup, origin)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (project_id, name) DO UPDATE SET
    relative_path = excluded.relative_path,
    repo_origin_url = excluded.repo_origin_url,
    default_branch = excluded.default_branch,
    registered_at = excluded.registered_at,
    git_status = excluded.git_status,
    source_path = excluded.source_path,
    setup = excluded.setup
WHERE workspace_repos.origin = excluded.origin;

-- name: ListWorkspaceRepos :many
SELECT project_id, name, relative_path, repo_origin_url, default_branch, registered_at, git_status, source_path, setup, origin
FROM workspace_repos
WHERE project_id = ?
ORDER BY relative_path, name;

-- name: UpsertSessionWorktree :exec
INSERT INTO session_worktrees (session_id, repo_name, branch, base_sha, base_ref, creation_sha, worktree_path, preserved_ref, state, repo_path)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (session_id, repo_name) DO UPDATE SET
    branch = excluded.branch,
    base_sha = excluded.base_sha,
    base_ref = excluded.base_ref,
    creation_sha = excluded.creation_sha,
    worktree_path = excluded.worktree_path,
    preserved_ref = excluded.preserved_ref,
    state = excluded.state,
    repo_path = CASE WHEN excluded.repo_path <> '' THEN excluded.repo_path ELSE session_worktrees.repo_path END;

-- name: GetSessionWorktree :one
SELECT session_id, repo_name, branch, base_sha, worktree_path, preserved_ref, state, base_ref, creation_sha, repo_path
FROM session_worktrees
WHERE session_id = ? AND repo_name = ?;

-- name: ListSessionWorktrees :many
SELECT session_id, repo_name, branch, base_sha, worktree_path, preserved_ref, state, base_ref, creation_sha, repo_path
FROM session_worktrees
WHERE session_id = ?
ORDER BY CASE WHEN repo_name = '__root__' THEN 0 ELSE 1 END, repo_name;

-- name: DeleteSessionWorktrees :exec
DELETE FROM session_worktrees WHERE session_id = ?;

-- name: SetSessionWorktreeBranch :exec
-- A task's background branch rename records the branch each repository holds.
UPDATE session_worktrees SET branch = sqlc.arg(branch)
WHERE session_id = sqlc.arg(session_id) AND repo_name = sqlc.arg(repo_name);

-- name: RecordSessionWorkspaceLayouts :exec
UPDATE sessions SET workspace_layout = sqlc.arg(workspace_layout)
WHERE project_id = sqlc.arg(project_id) AND workspace_layout = '';
