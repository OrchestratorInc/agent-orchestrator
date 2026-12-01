package sqlite

import (
	"testing"

	"github.com/pressly/goose/v3"
)

// A rollback past the bots migrations is refused while a bot session exists,
// and it is refused before anything is dropped: the bot, its repo and the
// session's link all survive. With no bot session left it goes through.
func TestBotsRollbackIsRefusedBeforeAnyBotDataIsDropped(t *testing.T) {
	const before = 20261130123509238
	db := openMigratedDatabaseCopy(t, before)
	upTo(t, db, 20261201065135220)
	mustExec(t, db, `INSERT INTO bots (id, name, color, created_at, updated_at) VALUES ('bot-1', 'Ops', 'blue', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO bot_repos (id, bot_id, name, path, added_at) VALUES ('repo-1', 'bot-1', 'api', '/tmp/api', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, kind, bot_id, bot_repo_id, num, created_at, updated_at, activity_last_at)
		VALUES ('home-1', 'bot', 'bot-1', 'repo-1', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `UPDATE bots SET home_session_id = 'home-1' WHERE id = 'bot-1'`)
	mustExec(t, db, `INSERT INTO bot_reports (id, bot_id, session_id, state, note, created_at, available_at)
		VALUES ('r-1', 'bot-1', 'home-1', 'done', 'Shipped', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)

	gooseMu.Lock()
	rollbackErr := goose.DownTo(db, "migrations", before)
	gooseMu.Unlock()
	if rollbackErr == nil {
		t.Fatal("rollback accepted an existing bot session")
	}
	var bots, repos, reports int
	var botID, home string
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM bots), (SELECT COUNT(*) FROM bot_repos), (SELECT COUNT(*) FROM bot_reports)`).Scan(&bots, &repos, &reports); err != nil || bots != 1 || repos != 1 || reports != 1 {
		t.Fatalf("after refused rollback: bots=%d repos=%d reports=%d err=%v", bots, repos, reports, err)
	}
	if err := db.QueryRow(`SELECT s.bot_id, b.home_session_id FROM sessions s JOIN bots b ON b.id = s.bot_id WHERE s.id = 'home-1'`).Scan(&botID, &home); err != nil || botID != "bot-1" || home != "home-1" {
		t.Fatalf("after refused rollback: session bot=%q home=%q err=%v", botID, home, err)
	}
	var version int64
	if err := db.QueryRow(`SELECT MAX(version_id) FROM goose_db_version WHERE is_applied = 1`).Scan(&version); err != nil || version != 20261201065135220 {
		t.Fatalf("version after refused rollback = %d, err = %v", version, err)
	}

	mustExec(t, db, `UPDATE sessions SET kind = 'worker' WHERE kind = 'bot'`)
	downTo(t, db, before)
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after rollback = %q, %v", integrity, err)
	}
}
