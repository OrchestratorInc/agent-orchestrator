//go:build !race

package sqlite

import (
	"strings"
	"testing"
)

const miniMaxCodeMigrationVersion int64 = 20261115072651599

// miniMaxCodePreviousVersion is the newest migration before MiniMax Code's.
// Rolling back to it undoes only the MiniMax step, not unrelated later schema.
const miniMaxCodePreviousVersion int64 = 20261115071147951

// TestMigrationAllowsMiniMaxCodeAndReversesBothHistoricalSchemas mirrors the
// fx and DeepSeek coverage: the new harness must be insertable on a current and a
// legacy-qm schema, an unknown harness must still be rejected, and the down
// migration must restore the exact prior constraint.
func TestMigrationAllowsMiniMaxCodeAndReversesBothHistoricalSchemas(t *testing.T) {
	for _, legacyQM := range []bool{false, true} {
		name := "current"
		if legacyQM {
			name = "legacy_qm"
		}
		t.Run(name, func(t *testing.T) {
			db := openMigratedDatabaseCopy(t, 194)
			if legacyQM {
				// The retained legacy 'qm' fixture harness sits before
				// 'codewhale' in every variant the migration rewrites, so anchor
				// there to produce a schema the migration still recognizes.
				mustExec(t, db, `PRAGMA writable_schema = ON`)
				mustExec(t, db, `UPDATE sqlite_master SET sql = replace(sql, '''openhands'', ''codewhale''', '''openhands'', ''qm'', ''codewhale''') WHERE type = 'table' AND name = 'sessions'`)
				mustExec(t, db, `PRAGMA writable_schema = RESET`)
			}
			upTo(t, db, miniMaxCodePreviousVersion)
			var before string
			if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&before); err != nil {
				t.Fatal(err)
			}
			mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('cc-project', '/tmp/cc-project', CURRENT_TIMESTAMP)`)
			insert := `INSERT INTO sessions (id, project_id, num, harness, created_at, updated_at, activity_last_at) VALUES (?, 'cc-project', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
			mustExec(t, db, insert, "existing-omp", 1, "omp")
			if legacyQM {
				mustExec(t, db, insert, "existing-qm", 2, "qm")
			}
			upTo(t, db, miniMaxCodeMigrationVersion)
			if _, err := db.Exec(insert, "cc-session", 3, "minimax-code"); err != nil {
				t.Fatalf("insert minimax-code session after migration: %v", err)
			}
			assertAppliedMigrations(t, db, miniMaxCodeMigrationVersion)
			if _, err := db.Exec(insert, "unknown", 4, "unknown-agent"); err == nil {
				t.Fatal("unknown harness bypassed the CHECK constraint")
			}
			// Clear the new harness value before downgrading to the older contract.
			mustExec(t, db, `UPDATE sessions SET harness = '' WHERE harness = 'minimax-code'`)
			downTo(t, db, miniMaxCodePreviousVersion)
			var after string
			if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE name = 'sessions'`).Scan(&after); err != nil || after != before {
				t.Fatalf("down migration did not restore original schema: %v", err)
			}
			if _, err := db.Exec(insert, "cc-after-down", 5, "minimax-code"); err == nil || !strings.Contains(err.Error(), "CHECK") {
				t.Fatalf("minimax-code insertion after downgrade = %v; want CHECK failure", err)
			}
			var integrity string
			if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
				t.Fatalf("integrity after downgrade = %q, %v", integrity, err)
			}
		})
	}
}

// Harness repair can place Memcode after MiniMax Code when a foreign 0202
// receipt skipped Memcode's SQL; rollback must still remove MiniMax Code.
func TestMiniMaxCodeDownAfterHarnessRepair(t *testing.T) {
	for _, skippedMemcode := range []bool{false, true} {
		name := "canonical"
		if skippedMemcode {
			name = "foreign_0202_receipt"
		}
		t.Run(name, func(t *testing.T) {
			db := openMigratedDatabaseCopy(t, 200)
			if skippedMemcode {
				mustExec(t, db, `INSERT INTO goose_db_version (version_id, is_applied) VALUES (202, 1)`)
			}
			if err := migrate(db); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			assertAppliedMigrations(t, db, miniMaxCodeMigrationVersion)
			downTo(t, db, miniMaxCodePreviousVersion)
			var after string
			if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`).Scan(&after); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(after, "'minimax-code'") || !strings.Contains(after, "'command-code'") || !strings.Contains(after, "'memcode'") {
				t.Fatalf("harness constraint after MiniMax Code rollback: %s", after)
			}
		})
	}
}
