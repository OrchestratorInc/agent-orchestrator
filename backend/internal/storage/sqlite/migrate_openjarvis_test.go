//go:build !race

package sqlite

import (
	"strings"
	"testing"
)

const openjarvisMigrationVersion = 20261224133205526

func TestMigrationAllowsOpenJarvisAndReversesSchema(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 20261224060000000)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('oj-project', '/tmp/oj-project', CURRENT_TIMESTAMP)`)
	insert := `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at) VALUES (?, 'oj-project', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
	mustExec(t, db, insert, "existing-freebuff", 1, "freebuff")
	if _, err := db.Exec(insert, "oj-before", 2, "openjarvis"); err == nil {
		t.Fatal("openjarvis accepted before its migration")
	}
	upTo(t, db, openjarvisMigrationVersion)
	if _, err := db.Exec(insert, "oj-session", 3, "openjarvis"); err != nil {
		t.Fatalf("insert openjarvis session after migration: %v", err)
	}
	if _, err := db.Exec(insert, "unknown", 4, "unknown-agent"); err == nil {
		t.Fatal("unknown harness bypassed the CHECK constraint")
	}
	mustExec(t, db, `UPDATE sessions SET harness = '' WHERE harness = 'openjarvis'`)
	downTo(t, db, 20261224060000000)
	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&after); err != nil || after != before {
		t.Fatalf("down migration did not restore original schema: %v", err)
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after downgrade = %q, %v", integrity, err)
	}
}

func TestOpenJarvisSchemaRepairAddsMissingHarness(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 20261224060000000)
	if err := reconcileHarnessConstraint(db); err != nil {
		t.Fatalf("repair: %v", err)
	}
	var schema string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&schema); err != nil {
		t.Fatal(err)
	}
	for _, harness := range []string{"'memcode'", "'hermes'", "'freebuff'", "'openjarvis'", "'fake'"} {
		if strings.Count(schema, harness) != 1 {
			t.Fatalf("repair lost or duplicated %s: %s", harness, schema)
		}
	}
}

func TestOpenJarvisMigrationDownResumesAfterInterruptedRewrite(t *testing.T) {
	const baseline int64 = 20261224060000000
	db := openMigratedDatabaseCopy(t, baseline)
	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	upTo(t, db, openjarvisMigrationVersion)
	mustExec(t, db, `PRAGMA writable_schema = ON`)
	mustExec(t, db, `UPDATE sqlite_master SET sql = replace(sql, '''openjarvis'', ', '') WHERE type = 'table' AND name = 'sessions'`)
	mustExec(t, db, `PRAGMA writable_schema = RESET`)
	downTo(t, db, baseline)
	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&after); err != nil || after != before {
		t.Fatalf("resumed down left schema %q, %v; want the prior schema", after, err)
	}
}

func TestOpenJarvisMigrationDownRefusesOpenJarvisSessions(t *testing.T) {
	const baseline int64 = 20261224060000000
	db := openMigratedDatabaseCopy(t, baseline)
	upTo(t, db, openjarvisMigrationVersion)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('oj-project', '/tmp/oj-project', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at) VALUES ('oj-session', 'oj-project', 1, 'openjarvis', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	if err := downToErr(db, baseline); err == nil {
		t.Fatal("down removed OpenJarvis from the constraint while a OpenJarvis session exists")
	}
	var sql string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&sql); err != nil || !strings.Contains(sql, "'openjarvis'") {
		t.Fatalf("refused down changed the schema: %q, %v", sql, err)
	}
}
