//go:build !race

package sqlite

import "testing"

func TestOrchestratorBlockedReportsMigratesUpAndDown(t *testing.T) {
	const before, version = 20261217141834809, 20261217160000000
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at)
		VALUES ('web-1', 'web', 1, 'claude-code', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	if _, err := db.Exec(`INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('x', 'web-1', 'web', 'blocked', 'need a key', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("a blocked report was stored before the migration")
	}
	upTo(t, db, version)

	mustExec(t, db, `INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r1', 'web-1', 'web', 'blocked', 'need a key', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, target_session_id, match_state, instruction, created_at, fire_mode)
		VALUES ('w1', 'web', 'event_watch', 'web-1', 'blocked', 'help it', CURRENT_TIMESTAMP, 'on_event')`)
	mustExec(t, db, `INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at, settlement_deadline)
		VALUES ('w2', 'web-1', 'web', 'waiting', 'CI', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	if _, err := db.Exec(`INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at, settlement_deadline)
		VALUES ('c1', 'web-1', 'web', 'checkpoint', 'x', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("a checkpoint with a deadline was stored")
	}
	if _, err := db.Exec(`INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r2', 'web-1', 'web', 'sleeping', 'x', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("an unknown report state was stored")
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity_check = %q, %v", integrity, err)
	}

	if err := downToErr(db, before); err == nil {
		t.Fatal("rolled back while blocked rows exist")
	}
	mustExec(t, db, `DELETE FROM reports WHERE state = 'blocked'`)
	mustExec(t, db, `DELETE FROM orchestrator_follow_ups WHERE match_state = 'blocked'`)
	downTo(t, db, before)
	var waits int
	if err := db.QueryRow(`SELECT COUNT(*) FROM reports WHERE id = 'w2' AND settlement_deadline IS NULL`).Scan(&waits); err != nil || waits != 1 {
		t.Fatalf("waiting report after rollback: %d, %v; want kept without its expected end", waits, err)
	}
	if _, err := db.Exec(`INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r3', 'web-1', 'web', 'blocked', 'x', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("a blocked report was stored after rollback")
	}
	upTo(t, db, version)
}
