-- +goose Up
-- Room for repos added from anywhere on disk and for roots Orchestrator owns.
-- Every column has a default that means what an existing row meant before.
ALTER TABLE workspace_repos ADD COLUMN source_path TEXT NOT NULL DEFAULT '';
ALTER TABLE workspace_repos ADD COLUMN setup TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(setup));
ALTER TABLE workspace_repos ADD COLUMN origin TEXT NOT NULL DEFAULT 'scan'
    CHECK (origin IN ('scan', 'added'));
ALTER TABLE projects ADD COLUMN root_managed INTEGER NOT NULL DEFAULT 0
    CHECK (root_managed IN (0, 1));
ALTER TABLE sessions ADD COLUMN workspace_layout TEXT NOT NULL DEFAULT ''
    CHECK (workspace_layout IN ('', 'single', 'nested', 'scratch'));
ALTER TABLE app_settings ADD COLUMN orchestrator_mode TEXT NOT NULL DEFAULT 'v1'
    CHECK (orchestrator_mode IN ('v1', 'v2'));
-- The source repo each session worktree came from, so a session keeps
-- restoring a repo after it is removed from its project.
ALTER TABLE session_worktrees ADD COLUMN repo_path TEXT NOT NULL DEFAULT '';

-- +goose Down
-- +goose StatementBegin
-- Refuse while an added repo, an owned root, a saved repo setup, or a session
-- worktree whose only record of its source is repo_path exists, so a
-- downgrade never drops one silently. Untouched scanned rows hold '{}'.
CREATE TEMP TABLE project_repos_down_guard (
    added_repos INTEGER CHECK (added_repos = 0),
    owned_roots INTEGER CHECK (owned_roots = 0),
    saved_setups INTEGER CHECK (saved_setups = 0),
    orphan_sources INTEGER CHECK (orphan_sources = 0)
);
INSERT INTO project_repos_down_guard
SELECT
    (SELECT COUNT(*) FROM workspace_repos WHERE origin = 'added'),
    (SELECT COUNT(*) FROM projects WHERE root_managed = 1),
    (SELECT COUNT(*) FROM workspace_repos WHERE json(setup) <> '{}'),
    (SELECT COUNT(*) FROM session_worktrees w JOIN sessions s ON s.id = w.session_id
        WHERE w.repo_path <> '' AND w.repo_name <> '__root__'
          AND NOT EXISTS (SELECT 1 FROM workspace_repos r WHERE r.project_id = s.project_id AND r.name = w.repo_name));
DROP TABLE project_repos_down_guard;
-- +goose StatementEnd
ALTER TABLE session_worktrees DROP COLUMN repo_path;
ALTER TABLE app_settings DROP COLUMN orchestrator_mode;
ALTER TABLE sessions DROP COLUMN workspace_layout;
ALTER TABLE projects DROP COLUMN root_managed;
ALTER TABLE workspace_repos DROP COLUMN origin;
ALTER TABLE workspace_repos DROP COLUMN setup;
ALTER TABLE workspace_repos DROP COLUMN source_path;
