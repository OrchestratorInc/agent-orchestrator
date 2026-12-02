package sqlite

import (
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
)

const (
	qoderCLIMigrationVersion  int64 = 20261201111900000
	qoderCLIMigrationBaseline int64 = 20261130152106924
)

// TestMigrationQoderCLIAllowsAndReversesTheHarness mirrors the hermes coverage:
// the new harness must be insertable, an unknown harness must still be rejected,
// a rollback that would strand existing rows must be refused, and a clean
// rollback must restore the exact prior constraint.
func TestMigrationQoderCLIAllowsAndReversesTheHarness(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 215)
	upTo(t, db, qoderCLIMigrationBaseline)

	var before string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&before); err != nil {
		t.Fatal(err)
	}

	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('qoder-project', '/tmp/qoder-project', CURRENT_TIMESTAMP)`)
	insert := `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at) VALUES (?, 'qoder-project', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
	mustExec(t, db, insert, "existing-omp", 1, "omp")

	upTo(t, db, qoderCLIMigrationVersion)
	if _, err := db.Exec(insert, "qoder-session", 2, "qodercli"); err != nil {
		t.Fatalf("insert qodercli session after migration: %v", err)
	}
	if _, err := db.Exec(insert, "unknown", 3, "unknown-agent"); err == nil {
		t.Fatal("unknown harness bypassed the CHECK constraint")
	}

	gooseMu.Lock()
	err := goose.DownTo(db, "migrations", qoderCLIMigrationBaseline)
	gooseMu.Unlock()
	if err == nil {
		t.Fatal("rollback accepted an existing qodercli session")
	}

	mustExec(t, db, `UPDATE sessions SET harness = 'omp' WHERE harness = 'qodercli'`)
	downTo(t, db, qoderCLIMigrationBaseline)

	var after string
	if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&after); err != nil {
		t.Fatal(err)
	}
	if after != before {
		t.Fatalf("down migration did not restore the prior constraint:\nbefore %s\nafter  %s", before, after)
	}
	if _, err := db.Exec(insert, "qoder-after-down", 4, "qodercli"); err == nil || !strings.Contains(err.Error(), "CHECK") {
		t.Fatalf("qodercli insertion after downgrade = %v; want CHECK failure", err)
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity after downgrade = %q, %v", integrity, err)
	}
}

func TestQoderCLIRepairMatchesMigration(t *testing.T) {
	migrated := openMigratedDatabaseCopy(t, 215)
	repaired := openMigratedDatabaseCopy(t, 215)
	upTo(t, migrated, qoderCLIMigrationBaseline)
	upTo(t, repaired, qoderCLIMigrationBaseline)
	upTo(t, migrated, qoderCLIMigrationVersion)
	if err := reconcileHarnessConstraint(repaired); err != nil {
		t.Fatalf("repair harness constraint: %v", err)
	}
	var want, got string
	const query = `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`
	if err := migrated.QueryRow(query).Scan(&want); err != nil {
		t.Fatal(err)
	}
	if err := repaired.QueryRow(query).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("repair and migration produced different sessions schemas:\nmigration %s\nrepair %s", want, got)
	}
}

func TestQoderCLIRepairNormalizesLegacyConstraintWithoutHermes(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 215)
	upTo(t, db, qoderCLIMigrationVersion)

	const query = `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`
	var freshSchema string
	if err := db.QueryRow(query).Scan(&freshSchema); err != nil {
		t.Fatal(err)
	}
	const prefix = "CHECK (harness IN ("
	start := strings.Index(freshSchema, prefix)
	if start == -1 {
		t.Fatal("fresh sessions schema is missing the harness CHECK")
	}
	end := strings.Index(freshSchema[start:], "'fake'))")
	if end == -1 {
		t.Fatal("fresh sessions schema is missing the end of the harness CHECK")
	}
	end += start + len("'fake'))")
	historical := strings.Replace(sessionsHarnessCheckWithoutMuse, "'fake'))", "'qodercli', 'fake'))", 1)
	mustExec(t, db, `PRAGMA writable_schema = ON`)
	mustExec(t, db, `UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = 'sessions'`, freshSchema[start:end], historical)
	mustExec(t, db, `PRAGMA writable_schema = RESET`)
	if err := reconcileHarnessConstraint(db); err != nil {
		t.Fatalf("repair historical harness constraint: %v", err)
	}

	var repaired string
	if err := db.QueryRow(query).Scan(&repaired); err != nil {
		t.Fatal(err)
	}
	for _, harness := range []string{"'muse'", "'hermes'", "'qodercli'"} {
		if !strings.Contains(repaired, harness) {
			t.Errorf("repaired schema is missing %s", harness)
		}
	}
}
