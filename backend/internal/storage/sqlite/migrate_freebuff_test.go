//go:build !race

package sqlite

import (
	"strings"
	"testing"
)

const freebuffMigrationVersion = 20261221091000000

// TestMigrationAllowsFreebuffAndReversesSchema checks that Freebuff becomes
// insertable, unknown harnesses stay rejected, and the down migration restores
// the exact prior constraint.
func TestMigrationAllowsFreebuffAndReversesSchema(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 20261221090000000)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('fb-project', '/tmp/fb-project', CURRENT_TIMESTAMP)`)
	insert := `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at) VALUES (?, 'fb-project', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
	mustExec(t, db, insert, "existing-memcode", 1, "memcode")
	if _, err := db.Exec(insert, "fb-before", 2, "freebuff"); err == nil {
		t.Fatal("freebuff accepted before its migration")
	}
	upTo(t, db, freebuffMigrationVersion)
	if _, err := db.Exec(insert, "fb-session", 3, "freebuff"); err != nil {
		t.Fatalf("insert freebuff session after migration: %v", err)
	}
	if _, err := db.Exec(insert, "unknown", 4, "unknown-agent"); err == nil {
		t.Fatal("unknown harness bypassed the CHECK constraint")
	}
	mustExec(t, db, `UPDATE sessions SET harness = '' WHERE harness = 'freebuff'`)
	downTo(t, db, 20261221090000000)
	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&after); err != nil || after != before {
		t.Fatalf("down migration did not restore original schema: %v", err)
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after downgrade = %q, %v", integrity, err)
	}
}

func TestFreebuffSchemaRepairAddsMissingHarness(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 20261221090000000)
	if err := reconcileHarnessConstraint(db); err != nil {
		t.Fatalf("repair: %v", err)
	}
	var schema string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&schema); err != nil {
		t.Fatal(err)
	}
	for _, harness := range []string{"'memcode'", "'hermes'", "'freebuff'", "'fake'"} {
		if strings.Count(schema, harness) != 1 {
			t.Fatalf("repair lost or duplicated %s: %s", harness, schema)
		}
	}
}

// Down runs without a transaction. If it stops after the schema rewrite, the
// version stays applied with Freebuff already gone; a retried Down must finish
// instead of rejecting that restored constraint.
func TestFreebuffMigrationDownResumesAfterInterruptedRewrite(t *testing.T) {
	const baseline int64 = 20261221090000000
	db := openMigratedDatabaseCopy(t, baseline)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	upTo(t, db, freebuffMigrationVersion)
	mustExec(t, db, `PRAGMA writable_schema = ON`)
	mustExec(t, db, `UPDATE sqlite_master SET sql = replace(sql, '''freebuff'', ', '') WHERE type = 'table' AND name = 'sessions'`)
	mustExec(t, db, `PRAGMA writable_schema = RESET`)
	downTo(t, db, baseline)
	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&after); err != nil || after != before {
		t.Fatalf("resumed down left schema %q, %v; want the prior schema", after, err)
	}
}

// Freebuff sessions would violate the restored CHECK, so Down still refuses
// while any exist.
func TestFreebuffMigrationDownRefusesFreebuffSessions(t *testing.T) {
	const baseline int64 = 20261221090000000
	db := openMigratedDatabaseCopy(t, baseline)
	upTo(t, db, freebuffMigrationVersion)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('fb-project', '/tmp/fb-project', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at) VALUES ('fb-session', 'fb-project', 1, 'freebuff', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	if err := downToErr(db, baseline); err == nil {
		t.Fatal("down removed Freebuff from the constraint while a Freebuff session exists")
	}
	var sql string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&sql); err != nil || !strings.Contains(sql, "'freebuff'") {
		t.Fatalf("refused down changed the schema: %q, %v", sql, err)
	}
}
