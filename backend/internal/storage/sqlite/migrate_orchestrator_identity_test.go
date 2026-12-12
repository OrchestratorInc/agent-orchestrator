//go:build !race

package sqlite

import "testing"

func TestOrchestratorIdentityColumnsMigrateUpAndDown(t *testing.T) {
	const before, version = 20261208214058723, 20261212114600000
	db := openMigratedDatabaseCopy(t, before)
	upTo(t, db, version)

	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP), ('api', '/tmp/api', CURRENT_TIMESTAMP)`)
	var orchestratorID string
	var revision int64
	if err := db.QueryRow(`SELECT orchestrator_id, identity_revision FROM projects WHERE id = 'web'`).Scan(&orchestratorID, &revision); err != nil || orchestratorID != "" || revision != 0 {
		t.Fatalf("new project defaults = %q, %d, %v; want empty id and revision 0", orchestratorID, revision, err)
	}
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at)
		VALUES ('web-1', 'web', 1, 'claude-code', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	var told int64
	if err := db.QueryRow(`SELECT identity_revision_told FROM sessions WHERE id = 'web-1'`).Scan(&told); err != nil || told != 0 {
		t.Fatalf("new session identity_revision_told = %d, %v; want 0", told, err)
	}
	mustExec(t, db, `UPDATE projects SET orchestrator_id = '6f1c2a7e-0d7b-4c51-9b7e-2f1f3c4d5e6f' WHERE id = 'web'`)
	if _, err := db.Exec(`UPDATE projects SET orchestrator_id = '6f1c2a7e-0d7b-4c51-9b7e-2f1f3c4d5e6f' WHERE id = 'api'`); err == nil {
		t.Fatal("a second project took the same orchestrator id")
	}

	downTo(t, db, before)
	for _, column := range []struct{ table, name string }{{"projects", "orchestrator_id"}, {"projects", "identity_revision"}, {"sessions", "identity_revision_told"}} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, column.table, column.name).Scan(&n); err != nil || n != 0 {
			t.Fatalf("%s.%s after rollback: count %d, %v", column.table, column.name, n, err)
		}
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after rollback = %q, %v", integrity, err)
	}
	upTo(t, db, version)
}
