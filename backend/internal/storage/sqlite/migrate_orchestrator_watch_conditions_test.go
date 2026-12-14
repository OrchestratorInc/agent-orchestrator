//go:build !race

package sqlite

import "testing"

func TestOrchestratorWatchConditionsMigratesUpAndDown(t *testing.T) {
	const before, version = 20261213080858000, 20261214090000000
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at)
		VALUES ('web-1', 'web', 1, 'claude-code', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r1', 'web-1', 'web', 'checkpoint', 'halfway', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, target_session_id, match_state, instruction, created_at)
		VALUES ('w1', 'web', 'event_watch', 'web-1', 'done', 'review it', CURRENT_TIMESTAMP)`)
	upTo(t, db, version)

	var followUpID, instruction string
	if err := db.QueryRow(`SELECT follow_up_id FROM reports WHERE id = 'r1'`).Scan(&followUpID); err != nil || followUpID != "" {
		t.Fatalf("existing report follow_up_id = %q, %v", followUpID, err)
	}
	if err := db.QueryRow(`SELECT instruction FROM orchestrator_follow_ups WHERE id = 'w1'`).Scan(&instruction); err != nil || instruction != "review it" {
		t.Fatalf("kept watch = %q, %v", instruction, err)
	}
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, target_session_id, due_at, match_state, instruction, created_at)
		VALUES ('w2', 'web', 'event_watch', 'web-1', CURRENT_TIMESTAMP, 'checkpoint', 'CI passes', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `UPDATE orchestrator_follow_ups SET status = 'timed_out', closed_at = CURRENT_TIMESTAMP WHERE id = 'w2'`)
	if _, err := db.Exec(`UPDATE orchestrator_follow_ups SET status = 'later', closed_at = CURRENT_TIMESTAMP WHERE id = 'w1'`); err == nil {
		t.Fatal("an unknown status was stored")
	}
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('tmp', '/tmp/tmp', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, due_at, instruction, created_at)
		VALUES ('t1', 'tmp', 'timer', CURRENT_TIMESTAMP, 'x', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `DELETE FROM projects WHERE id = 'tmp'`)
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM orchestrator_follow_ups WHERE project_id = 'tmp'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("follow-ups after project delete = %d, %v", n, err)
	}

	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('api', '/tmp/api', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, target_session_id, due_at, match_state, instruction, status, created_at, closed_at)
		VALUES ('w3', 'api', 'event_watch', 'api-1', CURRENT_TIMESTAMP, 'any', 'x', 'timed_out', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	downTo(t, db, before)
	var status string
	var due *string
	if err := db.QueryRow(`SELECT status, due_at FROM orchestrator_follow_ups WHERE id = 'w3'`).Scan(&status, &due); err != nil || status != "canceled" || due != nil {
		t.Fatalf("rolled back watch = %q, %v, %v", status, due, err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('reports') WHERE name = 'follow_up_id'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("reports.follow_up_id after rollback: %d, %v", n, err)
	}
	upTo(t, db, version)
}
