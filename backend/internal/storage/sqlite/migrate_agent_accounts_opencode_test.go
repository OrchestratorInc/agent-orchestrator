//go:build !race

package sqlite

import (
	"database/sql"
	"testing"
	"time"
)

// TestOpencodeAccountsMigrationAcceptsTheProvider: after the upgrade every
// account table takes opencode accounts, and still refuses an unknown
// provider.
func TestOpencodeAccountsMigrationAcceptsTheProvider(t *testing.T) {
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

	now := time.Date(2026, 12, 18, 19, 0, 0, 0, time.UTC)
	mustExec(t, db, `INSERT INTO projects(id,path,registered_at) VALUES ('p1','/tmp/p1',?)`, now)
	mustExec(t, db, `INSERT INTO sessions(id,project_id,num,harness,created_at,updated_at,activity_last_at) VALUES ('s1','p1',1,'opencode',?,?,?)`, now, now, now)
	mustExec(t, db, `INSERT INTO agent_accounts (id, provider, home, created_at) VALUES ('a1', 'opencode', '/accounts/opencode/a1', ?)`, now)
	mustExec(t, db, `INSERT INTO agent_account_defaults (provider, account_id) VALUES ('opencode', 'a1')`)
	mustExec(t, db, `INSERT INTO session_agent_accounts (session_id, provider, account_id, bound_at) VALUES ('s1', 'opencode', 'a1', ?)`, now)

	if _, err := db.Exec(`INSERT INTO agent_accounts (id, provider, home, created_at) VALUES ('a2', 'unknown', '/accounts/unknown/a2', ?)`, now); err == nil {
		t.Fatal("an unknown provider was accepted: the provider CHECK is gone")
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity %s: %v", integrity, err)
	}
}

// TestOpencodeAccountsMigrationKeepsExistingSessionsOnTheComputersLogin:
// a session from before opencode accounts ran on the computer's own OpenCode
// login, so the upgrade records that, as the agy migration did for agy, and a
// default picked later does not move it. The rollback removes those records.
func TestOpencodeAccountsMigrationKeepsExistingSessionsOnTheComputersLogin(t *testing.T) {
	const before, version = 20261217205044000, 20261218190633118
	db := openMigratedDatabaseCopy(t, before)
	created := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	mustExec(t, db, `INSERT INTO projects(id,path,registered_at) VALUES ('p1','/tmp/p1',?)`, created)
	mustExec(t, db, `INSERT INTO sessions(id,project_id,num,harness,created_at,updated_at,activity_last_at) VALUES ('old-opencode','p1',1,'opencode',?,?,?)`, created, created, created)

	upTo(t, db, version)
	var account string
	var boundAt time.Time
	if err := db.QueryRow(`SELECT account_id, bound_at FROM session_agent_accounts WHERE session_id = 'old-opencode' AND provider = 'opencode'`).Scan(&account, &boundAt); err != nil {
		t.Fatalf("read binding: %v", err)
	}
	if account != "device-opencode" || !boundAt.Equal(created) {
		t.Fatalf("binding = %s at %v, want device-opencode at the session's creation %v", account, boundAt, created)
	}

	downTo(t, db, before)
	var rows int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_agent_accounts WHERE provider = 'opencode'`).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("opencode bindings after rollback = %d, %v", rows, err)
	}
	if _, err := db.Exec(`INSERT INTO agent_account_defaults (provider, account_id) VALUES ('opencode', 'a1')`); err == nil {
		t.Fatal("the rollback kept the opencode provider in the CHECK")
	}
}

// TestOpencodeAccountsRollbackRefusalChangesNothing: a saved opencode account
// refuses the rollback before it removes anything, so the computer's own
// bindings and the provider stay as they were.
func TestOpencodeAccountsRollbackRefusalChangesNothing(t *testing.T) {
	const before, version = 20261217205044000, 20261218190633118
	db := openMigratedDatabaseCopy(t, before)
	created := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	mustExec(t, db, `INSERT INTO projects(id,path,registered_at) VALUES ('p1','/tmp/p1',?)`, created)
	mustExec(t, db, `INSERT INTO sessions(id,project_id,num,harness,created_at,updated_at,activity_last_at) VALUES ('old-opencode','p1',1,'opencode',?,?,?)`, created, created, created)
	upTo(t, db, version)
	mustExec(t, db, `INSERT INTO agent_accounts (id, provider, home, created_at) VALUES ('a1', 'opencode', '/accounts/opencode/a1', ?)`, created)

	if err := tryDownTo(db, before); err == nil {
		t.Fatal("rollback succeeded with a saved opencode account")
	}
	var device int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_agent_accounts WHERE session_id = 'old-opencode' AND account_id = 'device-opencode'`).Scan(&device); err != nil || device != 1 {
		t.Fatalf("device bindings after a refused rollback = %d, %v; want 1", device, err)
	}
	mustExec(t, db, `INSERT INTO agent_account_defaults (provider, account_id) VALUES ('opencode', 'a1')`)
}
