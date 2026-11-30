package sqlite

import (
	"database/sql"
	"reflect"
	"testing"
)

// Goose commits each migration on its own, so quitting during an upgrade can
// leave a database anywhere inside the Chat migrations 0066-0079, beside main's
// own 0052-0065. The Chat renumber repair must not read that as a branch
// database from before the renumber and record the rest of 0066-0079 unapplied:
// a database stopped at 0067 then never got 0068's conversations.model, and a
// later migration failed on it.
func TestChatRenumberRepairLeavesAnInterruptedUpgradeAlone(t *testing.T) {
	for version := int64(66); version < 79; version++ {
		db := openMigratedDatabaseCopy(t, version)
		if err := repairRenumberedChatMigrationHistory(db); err != nil {
			t.Fatalf("stopped after %d: repair: %v", version, err)
		}
		var recorded int
		if err := db.QueryRow(`
SELECT COUNT(*) FROM goose_db_version WHERE is_applied = 1 AND version_id > ? AND version_id <= 79
`, version).Scan(&recorded); err != nil {
			t.Fatal(err)
		}
		if recorded != 0 {
			t.Errorf("stopped after %d: the repair recorded %d unapplied Chat migrations as applied", version, recorded)
		}
		var mainModelUsage int
		if err := db.QueryRow(`SELECT COUNT(*) FROM goose_db_version WHERE is_applied = 1 AND version_id = 52`).Scan(&mainModelUsage); err != nil {
			t.Fatal(err)
		}
		if mainModelUsage == 0 {
			t.Errorf("stopped after %d: the repair released main's 0052", version)
		}
	}
}

func TestMigrateFinishesAnUpgradeInterruptedInsideTheChatMigrations(t *testing.T) {
	db := openMigratedDatabaseCopy(t, 67)
	if err := migrate(db); err != nil {
		t.Fatalf("migrate a database stopped after 0067: %v", err)
	}
	if got := tableColumns(t, db, "conversations"); !containsString(got, "model") {
		t.Fatalf("conversations columns = %v, want 0068's model", got)
	}
	if got, want := fullSchema(t, db), fullSchema(t, freshlyMigratedDatabase(t)); !reflect.DeepEqual(got, want) {
		t.Fatalf("schema after finishing the upgrade differs from a fresh database:\n got %d objects\nwant %d objects", len(got), len(want))
	}
}

func freshlyMigratedDatabase(t testing.TB) *sql.DB {
	t.Helper()
	db := openEmptyDatabase(t)
	if err := migrate(db); err != nil {
		t.Fatalf("migrate a fresh database: %v", err)
	}
	return db
}

func openEmptyDatabase(t testing.TB) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", databaseURI(t.TempDir())+pragmas)
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

// fullSchema lists the schema's tables, indexes, triggers and views by
// their SQL, leaving out goose's own ledger.
func fullSchema(t testing.TB, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT type || ' ' || name || ' ' || COALESCE(sql, '') FROM sqlite_master
WHERE name NOT LIKE 'sqlite_%' AND name <> 'goose_db_version' ORDER BY type, name`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var object string
		if err := rows.Scan(&object); err != nil {
			t.Fatal(err)
		}
		out = append(out, object)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func containsString(values []string, want string) bool {
	for _, v := range values {
		if v == want {
			return true
		}
	}
	return false
}
