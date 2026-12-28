//go:build !race

package sqlite

import "testing"

func TestSessionStartedByUserBackfill(t *testing.T) {
	const (
		before = 20261219210000000
		added  = 20261220092013000
	)
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('p', '/p', CURRENT_TIMESTAMP)`)
	for i, s := range []struct{ id, kind, creator, hash string }{
		{"mine", "worker", "user", "v1:ab"}, {"moved", "worker", "user", "ab"}, {"orch", "orchestrator", "user", "v1:ab"}, {"spawned", "worker", "orchestrator", ""},
		{"intake", "worker", "automation", ""}, {"old", "worker", "", "v1:ab"},
	} {
		mustExec(t, db, `INSERT INTO sessions (id, project_id, num, kind, harness, activity_state, activity_last_at, created_at, updated_at, client_request_hash)
			VALUES (?, 'p', ?, ?, 'codex', 'idle', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)`, s.id, i+1, s.kind, s.hash)
		if s.creator != "" {
			mustExec(t, db, `INSERT INTO session_telemetry (session_id, created_by) VALUES (?, ?)`, s.id, s.creator)
		}
	}
	upTo(t, db, added)
	var ids string
	if err := db.QueryRow(`SELECT group_concat(id) FROM sessions WHERE started_by_user = 1`).Scan(&ids); err != nil || ids != "mine" {
		t.Fatalf("started by the user = %q, err=%v; want only mine", ids, err)
	}
	downTo(t, db, before)
}
