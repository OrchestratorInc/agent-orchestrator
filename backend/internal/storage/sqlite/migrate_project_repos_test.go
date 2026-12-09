//go:build !race

package sqlite

import (
	"testing"

	"github.com/pressly/goose/v3"
)

func TestProjectReposRollbackIsRefusedWhileAddedReposOwnedRootsOrSetupsExist(t *testing.T) {
	const before, version = 20261208165929682, 20261208214058723
	db := openMigratedDatabaseCopy(t, before)
	upTo(t, db, version)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at, kind, root_managed) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP, 'workspace', 1)`)
	mustExec(t, db, `INSERT INTO workspace_repos (project_id, name, relative_path, registered_at, source_path, origin)
		VALUES ('web', 'landing', 'landing', CURRENT_TIMESTAMP, '/src/landing', 'added')`)

	refused := func(state string) {
		t.Helper()
		gooseMu.Lock()
		err := goose.DownTo(db, "migrations", before)
		gooseMu.Unlock()
		if err == nil {
			t.Fatalf("rollback accepted %s", state)
		}
		var applied int64
		if err := db.QueryRow(`SELECT MAX(version_id) FROM goose_db_version WHERE is_applied = 1`).Scan(&applied); err != nil || applied != version {
			t.Fatalf("version after refused rollback = %d, err = %v", applied, err)
		}
	}
	refused("an added repo")
	mustExec(t, db, `DELETE FROM workspace_repos WHERE origin = 'added'`)
	refused("an owned root")
	mustExec(t, db, `UPDATE projects SET root_managed = 0`)
	mustExec(t, db, `INSERT INTO workspace_repos (project_id, name, relative_path, registered_at, setup)
		VALUES ('web', 'api', 'api', CURRENT_TIMESTAMP, '{"env":{"PORT":"3000"}}'),
		       ('web', 'docs', 'docs', CURRENT_TIMESTAMP, '{}')`)
	refused("a scanned repo's saved setup")
	mustExec(t, db, `UPDATE workspace_repos SET setup = '{}'`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at)
		VALUES ('web-1', 'web', 1, 'claude-code', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO session_worktrees (session_id, repo_name, branch, base_sha, worktree_path, repo_path)
		VALUES ('web-1', '__root__', 'b', 's', '/ws/web-1', '/tmp/web'),
		       ('web-1', 'api', 'b', 's', '/ws/web-1/api', '/src/api'),
		       ('web-1', 'gone', 'b', 's', '/ws/web-1/gone', '/src/gone')`)
	refused("a session worktree whose repo left the project")
	mustExec(t, db, `DELETE FROM session_worktrees WHERE repo_name = 'gone'`)
	downTo(t, db, before)
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after rollback = %q, %v", integrity, err)
	}
}
