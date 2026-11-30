package sqlite

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/pressly/goose/v3"
)

func latestMigrationVersion(t *testing.T) int64 {
	t.Helper()
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	migrations, err := goose.CollectMigrations("migrations", 0, goose.MaxVersion)
	if err != nil || len(migrations) == 0 {
		t.Fatalf("collect migrations: %d, %v", len(migrations), err)
	}
	return migrations[len(migrations)-1].Version
}

func TestAppliedMigrationCountChangesOnlyWhenMigrationsApply(t *testing.T) {
	db, err := sql.Open("ao-sqlite", databaseURI(t.TempDir())+pragmas)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	migrateCounting := func() (before, after int64) {
		t.Helper()
		before, err := appliedMigrationCount(db)
		if err != nil {
			t.Fatal(err)
		}
		if err := migrate(db); err != nil {
			t.Fatal(err)
		}
		after, err = appliedMigrationCount(db)
		if err != nil {
			t.Fatal(err)
		}
		return before, after
	}
	if before, after := migrateCounting(); before != 0 || after == 0 {
		t.Fatalf("first migrate: applied %d -> %d; want a change from none", before, after)
	}
	if before, after := migrateCounting(); before != after {
		t.Fatalf("second migrate: applied %d -> %d; want no change", before, after)
	}
}

// A migration that rebuilds a table with foreign keys off can leave a row
// whose parent is gone, and its PRAGMA foreign_key_check cannot fail. The open
// that applied it must still succeed, and report the orphan.
func TestOpenReportsRowsLeftWithoutAParentAfterMigrating(t *testing.T) {
	dir := t.TempDir()
	db := openMigratedDatabaseCopyAt(t, dir, latestMigrationVersion(t)-1, noForeignKeysDSN)
	mustExec(t, db, `INSERT INTO pr_checks (pr_url, name, commit_hash, created_at) VALUES ('https://github.com/o/r/pull/404', 'ci', 'abc', CURRENT_TIMESTAMP)`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open must not refuse a database with orphaned rows: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	want := ForeignKeyViolation{Table: "pr_checks", Parent: "pr", Rows: 1}

	reported := make(chan []ForeignKeyViolation, 1)
	store.SetForeignKeyViolationObserver(func(found []ForeignKeyViolation) { reported <- found })
	select {
	case found := <-reported:
		if len(found) != 1 || found[0] != want {
			t.Fatalf("background check reported %+v, want [%+v]", found, want)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the open that applied a migration never reported the orphaned row")
	}

	found, err := store.ForeignKeyViolations(context.Background())
	if err != nil || len(found) != 1 || found[0] != want {
		t.Fatalf("ForeignKeyViolations = %+v, %v; want [%+v]", found, err, want)
	}
}

func TestForeignKeyViolationsIsEmptyOnAFreshDatabase(t *testing.T) {
	store, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	found, err := store.ForeignKeyViolations(context.Background())
	if err != nil || len(found) != 0 {
		t.Fatalf("ForeignKeyViolations = %+v, %v; want none", found, err)
	}
}
