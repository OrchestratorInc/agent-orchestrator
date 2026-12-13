//go:build !race

package sqlite

import "testing"

func TestOrchestratorWakeFilterMigratesUpAndDown(t *testing.T) {
	const before, version = 20261212114600000, 20261213080858000
	db := openMigratedDatabaseCopy(t, before)
	upTo(t, db, version)

	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at)
		VALUES ('web-1', 'web', 1, 'claude-code', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO reports (id, session_id, project_id, state, note, created_at, available_at)
		VALUES ('r1', 'web-1', 'web', 'checkpoint', 'halfway', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	var decision, reason *string
	if err := db.QueryRow(`SELECT filter_decision, filter_reason FROM reports WHERE id = 'r1'`).Scan(&decision, &reason); err != nil || decision != nil || reason != nil {
		t.Fatalf("existing report filter = %v, %v, %v; want NULLs", decision, reason, err)
	}
	mustExec(t, db, `UPDATE reports SET filter_decision = 'ride_along', filter_reason = 'checkpoint' WHERE id = 'r1'`)
	if _, err := db.Exec(`UPDATE reports SET filter_decision = 'later' WHERE id = 'r1'`); err == nil {
		t.Fatal("an unknown filter decision was stored")
	}

	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, due_at, instruction, created_at)
		VALUES ('t1', 'web', 'timer', CURRENT_TIMESTAMP, 'check the build', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, target_session_id, match_state, instruction, created_at)
		VALUES ('w1', 'web', 'event_watch', 'web-1', 'done', 'review it', CURRENT_TIMESTAMP)`)
	for name, stmt := range map[string]string{
		"timer without due_at": `INSERT INTO orchestrator_follow_ups (id, project_id, kind, instruction, created_at) VALUES ('x1', 'web', 'timer', 'x', CURRENT_TIMESTAMP)`,
		"watch without worker": `INSERT INTO orchestrator_follow_ups (id, project_id, kind, match_state, instruction, created_at) VALUES ('x2', 'web', 'event_watch', 'done', 'x', CURRENT_TIMESTAMP)`,
		"fired without closed": `UPDATE orchestrator_follow_ups SET status = 'fired' WHERE id = 't1'`,
	} {
		if _, err := db.Exec(stmt); err == nil {
			t.Fatalf("%s was accepted", name)
		}
	}
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('api', '/tmp/api', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, due_at, instruction, created_at)
		VALUES ('t2', 'api', 'timer', CURRENT_TIMESTAMP, 'x', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `DELETE FROM projects WHERE id = 'api'`)
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM orchestrator_follow_ups WHERE project_id = 'api'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("follow-ups after project delete = %d, %v", n, err)
	}

	downTo(t, db, before)
	for _, column := range []string{"filter_decision", "filter_reason"} {
		if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('reports') WHERE name = ?`, column).Scan(&n); err != nil || n != 0 {
			t.Fatalf("reports.%s after rollback: count %d, %v", column, n, err)
		}
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name = 'orchestrator_follow_ups'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("follow-ups table after rollback: %d, %v", n, err)
	}
	upTo(t, db, version)
}
