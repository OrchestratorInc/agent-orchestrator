package sqlite

import (
	"database/sql"
	"strings"
	"testing"
)

// TestMigrationAllowsZCodeAndReversesTheCurrentSchema mirrors the Command Code
// coverage: zcode must be insertable on the schema this migration upgrades, an
// unknown harness must still be rejected, and the down migration must restore
// the exact prior constraint.
func TestMigrationAllowsZCodeAndReversesTheCurrentSchema(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 20261109072438921)
	upTo(t, db, 20261109072438921)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	zcodeMustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('zc-project', '/tmp/zc-project', CURRENT_TIMESTAMP)`)
	insert := `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at) VALUES (?, 'zc-project', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
	zcodeMustExec(t, db, insert, "existing-omp", 1, "omp")
	upTo(t, db, 20261109174351470)
	if _, err := db.Exec(insert, "zc-session", 2, "zcode"); err != nil {
		t.Fatalf("insert zcode session after migration: %v", err)
	}
	if _, err := db.Exec(insert, "unknown", 3, "unknown-agent"); err == nil {
		t.Fatal("unknown harness bypassed the CHECK constraint")
	}
	// Clear the new harness value before downgrading to the older contract.
	zcodeMustExec(t, db, `UPDATE sessions SET harness = '' WHERE harness = 'zcode'`)
	downTo(t, db, 20261109072438921)
	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&after); err != nil || after != before {
		t.Fatalf("down migration did not restore original schema: %v", err)
	}
	if _, err := db.Exec(insert, "zc-after-down", 4, "zcode"); err == nil || !strings.Contains(err.Error(), "CHECK") {
		t.Fatalf("zcode insertion after downgrade = %v; want CHECK failure", err)
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after downgrade = %q, %v", integrity, err)
	}
}

// TestMigrationDownStripsZcodeBeforeAnyElement covers the constraint variant
// the schema repair can produce on a database that skipped an earlier harness
// migration: zcode sits before another harness element instead of directly
// before the trailing fake fixture. The down replacement must remove the
// 'zcode', element wherever it appears, or the rollback silently keeps zcode
// allowed.
func TestMigrationDownStripsZcodeBeforeAnyElement(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 20261109174351470)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	// Reshape the constraint into the repaired variant with zcode before
	// command-code: move zcode off the fake anchor, then re-insert it ahead of
	// command-code (both edits mirror what reconcileHarnessConstraint writes).
	zcodeMustExec(t, db, `PRAGMA writable_schema = ON`)
	zcodeMustExec(t, db, `UPDATE sqlite_master SET sql = replace(sql, '''zcode'', ''fake''))', '''command-code'', ''fake''))') WHERE type = 'table' AND name = 'sessions'`)
	zcodeMustExec(t, db, `UPDATE sqlite_master SET sql = replace(sql, '''command-code'', ', '''zcode'', ''command-code'', ') WHERE type = 'table' AND name = 'sessions'`)
	zcodeMustExec(t, db, `PRAGMA writable_schema = RESET`)
	var reshaped string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&reshaped); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(reshaped, `'zcode', 'command-code'`) {
		t.Fatalf("fixture did not place zcode before command-code: %s", reshaped)
	}
	downTo(t, db, 20261109072438921)
	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&after); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(after, "'zcode'") {
		t.Fatalf("downgrade left zcode in the sessions constraint: %s", after)
	}
	if !strings.Contains(after, "'command-code'") {
		t.Fatalf("downgrade lost command-code: %s", after)
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after downgrade = %q, %v", integrity, err)
	}
}

func zcodeMustExec(t *testing.T, db *sql.DB, query string, args ...any) {
	t.Helper()
	if _, err := db.Exec(query, args...); err != nil {
		t.Fatalf("exec %s: %v", query, err)
	}
}
