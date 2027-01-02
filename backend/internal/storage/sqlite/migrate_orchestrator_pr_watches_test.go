//go:build !race

package sqlite

import "testing"

func TestOrchestratorPRWatchesMigratesUpAndDown(t *testing.T) {
	const before, version = 20261219210000000, 20261220140754261
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, target_session_id, match_state, instruction, created_at, fire_mode)
		VALUES ('w1', 'web', 'event_watch', 'web-1', 'blocked', 'help it', CURRENT_TIMESTAMP, 'on_event')`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, due_at, instruction, created_at, target_kind, match_event, fire_mode, related_ref, attempts, max_attempts)
		VALUES ('u1', 'web', 'timer', CURRENT_TIMESTAMP, 'nudge', CURRENT_TIMESTAMP, 'user', 'user_replied', 'unless_event_by', 'ntf_1', 1, 3)`)
	kept := func() {
		t.Helper()
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM orchestrator_follow_ups WHERE (id = 'w1' AND match_state = 'blocked' AND target_session_id = 'web-1')
			OR (id = 'u1' AND match_event = 'user_replied' AND related_ref = 'ntf_1' AND attempts = 1 AND max_attempts = 3)`).Scan(&n); err != nil || n != 2 {
			t.Fatalf("kept follow-ups = %d, %v", n, err)
		}
	}
	upTo(t, db, version)
	kept()
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, instruction, created_at, target_kind, match_event, fire_mode, related_ref)
		VALUES ('p1', 'web', 'event_watch', 'review', CURRENT_TIMESTAMP, 'pr', 'addressed', 'on_event', 'acme/web#1')`)
	if _, err := db.Exec(`UPDATE orchestrator_follow_ups SET related_ref = '' WHERE id = 'p1'`); err == nil {
		t.Fatal("a PR watch without a PR was stored")
	}
	downTo(t, db, before)
	kept()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM orchestrator_follow_ups`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("follow-ups after rollback = %d, %v", n, err)
	}
	upTo(t, db, version)
}

func TestFollowUpRequesterOfRowsFromBeforeItWasRecorded(t *testing.T) {
	const before, version = 20261225210433599, 20261226075709114
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO orchestrator_follow_ups (id, project_id, kind, due_at, target_session_id, match_state, instruction, created_at, target_kind, match_event, fire_mode, related_ref) VALUES
		('worker-timer', 'web', 'timer', CURRENT_TIMESTAMP, 'web-1', 'done', 'x', CURRENT_TIMESTAMP, 'worker', '', 'at_time', ''),
		('worker-watch', 'web', 'event_watch', NULL, 'web-1', 'done', 'x', CURRENT_TIMESTAMP, 'worker', '', 'on_event', ''),
		('nudge', 'web', 'timer', CURRENT_TIMESTAMP, '', '', 'x', CURRENT_TIMESTAMP, 'user', 'user_replied', 'unless_event_by', ''),
		('timer', 'web', 'timer', CURRENT_TIMESTAMP, '', '', 'x', CURRENT_TIMESTAMP, 'worker', '', 'at_time', ''),
		('user-timer', 'web', 'timer', CURRENT_TIMESTAMP, '', '', 'x', CURRENT_TIMESTAMP, 'user', '', 'at_time', ''),
		('pr-watch', 'web', 'event_watch', NULL, '', '', 'x', CURRENT_TIMESTAMP, 'pr', 'closed', 'on_event', 'acme/web#1')`)
	upTo(t, db, version)
	for id, want := range map[string]string{
		"worker-timer": "orchestrator", "worker-watch": "orchestrator", "nudge": "orchestrator", "timer": "", "user-timer": "", "pr-watch": "",
	} {
		var got string
		if err := db.QueryRow(`SELECT requested_by FROM orchestrator_follow_ups WHERE id = ?`, id).Scan(&got); err != nil || got != want {
			t.Errorf("%s requested_by = %q, %v; want %q", id, got, err, want)
		}
	}
	downTo(t, db, before)
	upTo(t, db, version)
}
