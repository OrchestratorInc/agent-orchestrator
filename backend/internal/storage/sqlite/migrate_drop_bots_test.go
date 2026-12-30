//go:build !race

package sqlite

import (
	"testing"

	"github.com/pressly/goose/v3"
)

// An install that turned bots on and made one upgrades cleanly: the bot, its
// repo and its events go, 'bot' leaves the vocabulary, and every bot session is
// archived as a standalone worker so no conversation is lost and none clutter
// the active sidebar.
func TestDropBotsRemovesBotDataAndVocabulary(t *testing.T) {
	const before, version = 20261219200000000, 20261219210000000
	db := openMigratedDatabaseCopy(t, before)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO bots (id, name, color, created_at, updated_at) VALUES ('bot-1', 'Ops', 'blue', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO bot_repos (id, bot_id, name, path, added_at) VALUES ('repo-1', 'bot-1', 'api', '/tmp/api', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, kind, bot_id, num, activity_state, is_terminated, is_pinned, pinned_at, created_at, updated_at, activity_last_at)
		VALUES ('home-1', 'bot', 'bot-1', 1, 'idle', 0, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, kind, bot_id, bot_repo_id, parent_session_id, num, activity_state, is_terminated, created_at, updated_at, activity_last_at)
		VALUES ('bw-1', 'worker', 'bot-1', 'repo-1', 'home-1', 2, 'active', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO session_bot_repos (session_id, bot_repo_id, position) VALUES ('bw-1', 'repo-1', 0)`)
	mustExec(t, db, `INSERT INTO session_worktrees (session_id, repo_name, branch, base_sha, worktree_path, state) VALUES ('bw-1', 'root', 'main', 'abc123', '/tmp/bots/bot-1/bw-1', 'removed')`)
	mustExec(t, db, `INSERT INTO notifications (id, session_id, type, title, body, status, created_at)
		VALUES ('n-bot', 'bw-1', 'turn_finished', 'Done', 'Reply', 'unread', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, kind, num, activity_state, is_terminated, created_at, updated_at, activity_last_at)
		VALUES ('web-1', 'web', 'worker', 1, 'idle', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO notifications (id, session_id, project_id, type, title, body, status, created_at)
		VALUES ('n-web', 'web-1', 'web', 'turn_finished', 'Done', 'Reply', 'unread', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `UPDATE app_settings SET bots_experience = 1`)

	upTo(t, db, version)

	var tables, archived, activeProject, botMarkers, botUnread, projectUnread int
	if err := db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM sqlite_schema WHERE name IN ('bots', 'bot_repos', 'session_bot_repos')),
		(SELECT COUNT(*) FROM sessions WHERE id IN ('home-1', 'bw-1') AND kind = 'worker' AND project_id IS NULL AND is_terminated = 1 AND activity_state = 'exited' AND is_pinned = 0 AND pinned_at IS NULL),
		(SELECT COUNT(*) FROM sessions WHERE id = 'web-1' AND is_terminated = 0 AND activity_state = 'idle'),
		(SELECT COUNT(*) FROM session_worktrees WHERE session_id IN ('home-1', 'bw-1')),
		(SELECT COUNT(*) FROM notifications WHERE id = 'n-bot' AND status = 'unread'),
		(SELECT COUNT(*) FROM notifications WHERE id = 'n-web' AND status = 'unread')`).Scan(&tables, &archived, &activeProject, &botMarkers, &botUnread, &projectUnread); err != nil {
		t.Fatal(err)
	}
	if tables != 0 || archived != 2 || activeProject != 1 || botMarkers != 0 || botUnread != 0 || projectUnread != 1 {
		t.Fatalf("after drop: bot tables=%d archived bot sessions=%d active project sessions=%d bot restore markers=%d bot unread=%d project unread=%d",
			tables, archived, activeProject, botMarkers, botUnread, projectUnread)
	}
	var botEvents int
	if err := db.QueryRow(`SELECT COUNT(*) FROM change_log WHERE event_type LIKE 'bot_%'`).Scan(&botEvents); err != nil || botEvents != 0 {
		t.Fatalf("bot change events = %d, %v", botEvents, err)
	}
	for _, column := range []struct{ table, name string }{{"sessions", "bot_id"}, {"sessions", "bot_repo_id"}, {"app_settings", "bots_experience"}} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, column.table, column.name).Scan(&n); err != nil || n != 0 {
			t.Fatalf("%s.%s still exists (%d, %v)", column.table, column.name, n, err)
		}
	}
	// The parent link is not a bot's: sessions use it for the workers they start.
	var parent int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'parent_session_id'`).Scan(&parent); err != nil || parent != 1 {
		t.Fatalf("sessions.parent_session_id after drop = %d, %v; want it kept", parent, err)
	}
	if _, err := db.Exec(`INSERT INTO sessions (id, kind, num, created_at, updated_at, activity_last_at)
		VALUES ('x-1', 'bot', 9, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`); err == nil {
		t.Fatal("a session of kind 'bot' was accepted after the drop")
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after drop = %q, %v", integrity, err)
	}
}

// The drop runs in one transaction: a failure part way leaves the bot schema
// as it was, and the next start runs it again cleanly.
func TestDropBotsRollsBackAndRetriesAfterAFailure(t *testing.T) {
	const before, version = 20261219200000000, 20261219210000000
	db := openMigratedDatabaseCopy(t, before)
	// An index on bot_repo_id makes dropping that column fail part way
	// through the drop.
	mustExec(t, db, `CREATE INDEX block_bot_repo_drop ON sessions (bot_repo_id, id)`)
	gooseMu.Lock()
	err := goose.UpTo(db, "migrations", version)
	gooseMu.Unlock()
	if err == nil {
		t.Fatal("the drop went through despite the blocking index")
	}
	var tables, columns int
	if err := db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM sqlite_schema WHERE name IN ('bots', 'bot_repos', 'session_bot_repos')),
		(SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name IN ('bot_id', 'bot_repo_id', 'parent_session_id'))`).Scan(&tables, &columns); err != nil {
		t.Fatal(err)
	}
	if tables != 3 || columns != 3 {
		t.Fatalf("after a failed drop: bot tables=%d bot columns=%d, want the schema untouched", tables, columns)
	}
	mustExec(t, db, `DROP INDEX block_bot_repo_drop`)
	upTo(t, db, version)
}
