//go:build !race

package sqlite

import (
	"database/sql"
	"testing"
	"time"

	"github.com/pressly/goose/v3"
)

// TestAgyAccountsMigrationAcceptsTheProvider: after the upgrade every
// account table takes agy accounts, and still refuses an unknown
// provider.
func TestAgyAccountsMigrationAcceptsTheProvider(t *testing.T) {
	dataDir := t.TempDir()
	store, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", databaseURI(dataDir)+pragmas)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	now := time.Date(2026, 11, 26, 9, 0, 0, 0, time.UTC)
	mustExec(t, db, `INSERT INTO projects(id,path,registered_at) VALUES ('p1','/tmp/p1',?)`, now)
	mustExec(t, db, `INSERT INTO sessions(id,project_id,num,harness,created_at,updated_at,activity_last_at) VALUES ('s1','p1',1,'agy',?,?,?)`, now, now, now)
	mustExec(t, db, `INSERT INTO agent_accounts (id, provider, home, created_at) VALUES ('a1', 'agy', '/accounts/agy/a1', ?)`, now)
	mustExec(t, db, `INSERT INTO agent_account_defaults (provider, account_id) VALUES ('agy', 'a1')`)
	mustExec(t, db, `INSERT INTO session_agent_accounts (session_id, provider, account_id, bound_at) VALUES ('s1', 'agy', 'a1', ?)`, now)

	if _, err := db.Exec(`INSERT INTO agent_accounts (id, provider, home, created_at) VALUES ('a2', 'unknown', '/accounts/unknown/a2', ?)`, now); err == nil {
		t.Fatal("an unknown provider was accepted: the provider CHECK is gone")
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity %s: %v", integrity, err)
	}
}

// TestAgyAccountsMigrationKeepsExistingSessionsOnTheComputersLogin:
// a session from before agy accounts ran on the computer's own agy
// login, so the upgrade records that, as 0210 did for Claude and Codex, and a
// default picked later does not move it. The rollback removes those records.
func TestAgyAccountsMigrationKeepsExistingSessionsOnTheComputersLogin(t *testing.T) {
	const before, version = 20261201214435151, 20261202150000000
	db := openMigratedDatabaseCopy(t, before)
	created := time.Date(2026, 11, 20, 8, 0, 0, 0, time.UTC)
	mustExec(t, db, `INSERT INTO projects(id,path,registered_at) VALUES ('p1','/tmp/p1',?)`, created)
	mustExec(t, db, `INSERT INTO sessions(id,project_id,num,harness,created_at,updated_at,activity_last_at) VALUES ('old-agy','p1',1,'agy',?,?,?)`, created, created, created)

	upTo(t, db, version)
	var account string
	var boundAt time.Time
	if err := db.QueryRow(`SELECT account_id, bound_at FROM session_agent_accounts WHERE session_id = 'old-agy' AND provider = 'agy'`).Scan(&account, &boundAt); err != nil {
		t.Fatalf("read binding: %v", err)
	}
	if account != "device-agy" || !boundAt.Equal(created) {
		t.Fatalf("binding = %s at %v, want device-agy at the session's creation %v", account, boundAt, created)
	}

	downTo(t, db, before)
	var rows int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_agent_accounts WHERE provider = 'agy'`).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("agy bindings after rollback = %d, %v", rows, err)
	}
	if _, err := db.Exec(`INSERT INTO agent_account_defaults (provider, account_id) VALUES ('agy', 'a1')`); err == nil {
		t.Fatal("the rollback kept the agy provider in the CHECK")
	}
}

// TestAgyAccountsRollbackRefusalChangesNothing: a saved agy
// account refuses the rollback before it removes anything, so the computer's
// own bindings and the provider stay as they were.
func TestAgyAccountsRollbackRefusalChangesNothing(t *testing.T) {
	const before, version = 20261201214435151, 20261202150000000
	db := openMigratedDatabaseCopy(t, before)
	created := time.Date(2026, 11, 20, 8, 0, 0, 0, time.UTC)
	mustExec(t, db, `INSERT INTO projects(id,path,registered_at) VALUES ('p1','/tmp/p1',?)`, created)
	mustExec(t, db, `INSERT INTO sessions(id,project_id,num,harness,created_at,updated_at,activity_last_at) VALUES ('old-agy','p1',1,'agy',?,?,?)`, created, created, created)
	upTo(t, db, version)
	mustExec(t, db, `INSERT INTO agent_accounts (id, provider, home, created_at) VALUES ('a1', 'agy', '/accounts/agy/a1', ?)`, created)

	if err := tryDownTo(db, before); err == nil {
		t.Fatal("rollback succeeded with a saved agy account")
	}
	var device int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_agent_accounts WHERE session_id = 'old-agy' AND account_id = 'device-agy'`).Scan(&device); err != nil || device != 1 {
		t.Fatalf("device bindings after a refused rollback = %d, %v; want 1", device, err)
	}
	mustExec(t, db, `INSERT INTO agent_account_defaults (provider, account_id) VALUES ('agy', 'a1')`)
}

// tryDownTo is downTo returning the rollback's error instead of failing.
func tryDownTo(db *sql.DB, version int64) error {
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		return err
	}
	return goose.DownTo(db, "migrations", version)
}
