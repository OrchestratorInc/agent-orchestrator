package sqlite

import (
	"database/sql"
	"reflect"
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
)

// A branch or nightly build that applied 0121 (sessions.reviewer_agent_config)
// before 0118 reached main led the reviewer-config repair to record 0118, the
// migration's pre-merge number. 0118, which lets conversation_turns hold
// 'cancelled' and relaxes its retry-source index, then never ran, and
// withdrawing a queued turn failed on the CHECK constraint.

func TestMigrateRunsTheCancelledTurnsRebuildAfterAnEarlyReviewerConfig(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 115)
	applyMigrationEarly(t, db, 121)
	if err := migrate(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	assertCancelledTurnsSchema(t, db)
}

func TestMigrateHealsADatabaseThatSkippedTheCancelledTurnsRebuild(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 115)
	seedConversationTurn(t, db)
	applyMigrationEarly(t, db, 121)
	// What the old repair did, then an older build migrating to head.
	mustExec(t, db, `INSERT INTO goose_db_version (version_id, is_applied) VALUES (118, 1)`)
	gooseUpWithoutRepairs(t, db)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'conversation_turns'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(before, "'cancelled'") {
		t.Fatal("fixture already accepts 'cancelled'; it does not reproduce the skipped rebuild")
	}

	if err := migrate(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	assertCancelledTurnsSchema(t, db)
	var state string
	if err := db.QueryRow(`SELECT state FROM conversation_turns WHERE id = 'turn-1'`).Scan(&state); err != nil || state != "running" {
		t.Fatalf("seeded turn after the heal: state=%q err=%v", state, err)
	}
	mustExec(t, db, `UPDATE conversation_turns SET state = 'cancelled' WHERE id = 'turn-1'`)
	if got, want := turnDependents(t, db), turnDependents(t, freshlyMigratedDatabaseForRepair(t)); !reflect.DeepEqual(got, want) {
		t.Fatalf("conversation_turns indexes and triggers after the heal:\n got %q\nwant %q", got, want)
	}
	if err := migrate(db); err != nil {
		t.Fatalf("second start: %v", err)
	}
}

// The case the repair exists for: a local run added the column without
// recording its migration. Goose must not replay the ALTER TABLE.
func TestReviewerConfigRepairRecordsAnUnrecordedColumnAt0121(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 120)
	mustExec(t, db, `ALTER TABLE sessions ADD COLUMN reviewer_agent_config TEXT NOT NULL DEFAULT ''`)
	if err := migrate(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	var recorded int
	if err := db.QueryRow(`SELECT COUNT(*) FROM goose_db_version WHERE version_id = 121 AND is_applied = 1`).Scan(&recorded); err != nil {
		t.Fatal(err)
	}
	if recorded == 0 {
		t.Fatal("0121 was not recorded")
	}
	assertCancelledTurnsSchema(t, db)
}

func assertCancelledTurnsSchema(t *testing.T, db *sql.DB) {
	t.Helper()
	var table, index string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'conversation_turns'`).Scan(&table); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(table, stateCheckAfter0118) {
		t.Fatalf("conversation_turns does not accept 'cancelled':\n%s", table)
	}
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'idx_conversation_turns_retry_source'`).Scan(&index); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(index, "UNIQUE") {
		t.Fatalf("retry-source index is still unique: %s", index)
	}
}

func seedConversationTurn(t *testing.T, db *sql.DB) {
	t.Helper()
	const now = "2026-09-01T00:00:00Z"
	mustExec(t, db, `INSERT INTO projects (id, path, display_name, registered_at) VALUES ('p1', '/tmp/p1', 'proj', ?)`, now)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, kind, activity_state, activity_last_at, is_terminated, session_mode, created_at, updated_at)
		VALUES ('ao-1', 'p1', 1, 'worker', 'idle', ?, 0, 'chat', ?, ?)`, now, now, now)
	mustExec(t, db, `INSERT INTO conversations (id, scope, project_id, session_id, current_session_id, latest_sequence, created_at, updated_at)
		VALUES ('conv-1', 'session', 'p1', 'ao-1', 'ao-1', 0, ?, ?)`, now, now)
	mustExec(t, db, `INSERT INTO conversation_turns (id, conversation_id, handled_by_session_id, provider_turn_id, state, requested_at)
		VALUES ('turn-1', 'conv-1', 'ao-1', 'provider-turn-1', 'running', ?)`, now)
}

func applyMigrationEarly(t *testing.T, db *sql.DB, version int64) {
	t.Helper()
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		t.Fatal(err)
	}
	migrations, err := goose.CollectMigrations("migrations", version-1, version)
	if err != nil || len(migrations) != 1 {
		t.Fatalf("collect %d: %v (%d found)", version, err, len(migrations))
	}
	if err := migrations[0].Up(db); err != nil {
		t.Fatalf("apply %d early: %v", version, err)
	}
}

func gooseUpWithoutRepairs(t *testing.T, db *sql.DB) {
	t.Helper()
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		t.Fatal(err)
	}
	if err := goose.Up(db, "migrations", goose.WithAllowMissing()); err != nil {
		t.Fatalf("goose up: %v", err)
	}
}

func freshlyMigratedDatabaseForRepair(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", databaseURI(t.TempDir())+pragmas)
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	if err := migrate(db); err != nil {
		t.Fatalf("migrate a fresh database: %v", err)
	}
	return db
}

func turnDependents(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT type || ' ' || name || ' ' || sql FROM sqlite_master
WHERE tbl_name = 'conversation_turns' AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}
