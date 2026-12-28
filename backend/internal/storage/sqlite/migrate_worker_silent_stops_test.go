//go:build !race

package sqlite

import (
	"database/sql"
	"testing"

	"github.com/pressly/goose/v3"
)

func downToErr(db *sql.DB, version int64) error {
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		return err
	}
	return goose.DownTo(db, "migrations", version)
}

func TestWorkerSilentStopsMigratesUpAndDown(t *testing.T) {
	const before, version = 20261214200300000, 20261214200400000
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at)
		VALUES ('web-1', 'web', 1, 'claude-code', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	if _, err := db.Exec(`INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('x', 'web-1', 'web', 'waiting', 'CI', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("a waiting report was stored before the migration")
	}
	upTo(t, db, version)

	mustExec(t, db, `INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r1', 'web-1', 'web', 'waiting', 'CI running', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r2', 'web-1', 'web', 'silent', 'stopped', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	if _, err := db.Exec(`INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r3', 'web-1', 'web', 'sleeping', 'x', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("an unknown report state was stored")
	}
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, target_session_id, match_state, instruction, created_at)
		VALUES ('w1', 'web', 'event_watch', 'web-1', 'silent', 'check on it', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO worker_turns (session_id, turn_started_at, turn_ended_at) VALUES ('web-1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)

	if err := downToErr(db, before); err == nil {
		t.Fatal("rolled back while waiting and silent rows exist")
	}
	mustExec(t, db, `DELETE FROM reports WHERE state IN ('waiting', 'silent')`)
	mustExec(t, db, `DELETE FROM orchestrator_follow_ups WHERE match_state = 'silent'`)
	downTo(t, db, before)
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name = 'worker_turns'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("worker_turns after rollback: %d, %v", n, err)
	}
	if _, err := db.Exec(`INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r4', 'web-1', 'web', 'waiting', 'x', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("a waiting report was stored after rollback")
	}
	upTo(t, db, version)
}
