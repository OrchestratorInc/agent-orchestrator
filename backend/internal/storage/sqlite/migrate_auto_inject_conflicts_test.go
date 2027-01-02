//go:build !race

package sqlite

import "testing"

func TestMigrationConflictSwitchTakesOverCIValue(t *testing.T) {
	const before, conflicts = 20270101091029066, 20270102080116865
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('p', '/tmp/p', CURRENT_TIMESTAMP)`)
	for num, ci := range []bool{false, true} {
		id := []string{"off", "on"}[num]
		if _, err := db.Exec(`INSERT INTO sessions (id, project_id, num, harness, auto_inject_ci, activity_last_at, created_at, updated_at)
			VALUES (?, 'p', ?, 'codex', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, id, num+1, ci); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO pr (url, session_id, auto_inject_ci, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)`, id, id, ci); err != nil {
			t.Fatal(err)
		}
	}

	upTo(t, db, conflicts)

	for _, query := range []string{
		`SELECT auto_inject_conflicts FROM sessions WHERE id = ?`,
		`SELECT auto_inject_conflicts FROM pr WHERE url = ?`,
	} {
		for id, want := range map[string]bool{"off": false, "on": true} {
			var got bool
			if err := db.QueryRow(query, id).Scan(&got); err != nil || got != want {
				t.Fatalf("%s [%s] = %v, %v; want %v", query, id, got, err, want)
			}
		}
	}
}
