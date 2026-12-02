package sqlite

import (
	"context"
	"database/sql"
	"io/fs"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pressly/goose/v3"
)

func collectedMigrations(t *testing.T) goose.Migrations {
	t.Helper()
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	migrations, err := goose.CollectMigrations("migrations", 0, goose.MaxVersion)
	if err != nil || len(migrations) == 0 {
		t.Fatalf("collect migrations: %d, %v", len(migrations), err)
	}
	return migrations
}

func latestMigrationVersion(t *testing.T) int64 {
	t.Helper()
	migrations := collectedMigrations(t)
	return migrations[len(migrations)-1].Version
}

func versionBefore(t *testing.T, version int64) int64 {
	t.Helper()
	migrations := collectedMigrations(t)
	for i := 1; i < len(migrations); i++ {
		if migrations[i].Version == version {
			return migrations[i-1].Version
		}
	}
	t.Fatalf("no shipped migration precedes %d", version)
	return 0
}

func TestMigrationReceiptsAdvanceWhenAMigrationRuns(t *testing.T) {
	db, err := sql.Open("ao-sqlite", databaseURI(t.TempDir())+pragmas)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	receipts := func() int64 {
		t.Helper()
		n, err := migrationReceipts(db)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	if got := receipts(); got != 0 {
		t.Fatalf("receipts before any migration = %d, want 0 (a new database)", got)
	}
	if err := migrate(db); err != nil {
		t.Fatal(err)
	}
	migrated := receipts()
	if migrated == 0 {
		t.Fatal("receipts after migrating = 0, want the migrations recorded")
	}
	if err := migrate(db); err != nil {
		t.Fatal(err)
	}
	if got := receipts(); got != migrated {
		t.Fatalf("receipts after a migrate with nothing to apply = %d, want %d", got, migrated)
	}
	// A deleted and rewritten receipt (as for migration 52) keeps the count but must move the counter.
	mustExec(t, db, `DELETE FROM goose_db_version WHERE id = (SELECT MAX(id) FROM goose_db_version)`)
	mustExec(t, db, `INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)`, latestMigrationVersion(t))
	if got := receipts(); got <= migrated {
		t.Fatalf("receipts after a receipt was written again = %d, want more than %d", got, migrated)
	}
}

// usageRebuild turns foreign keys off to rebuild usage_bindings and usage_sources.
const usageRebuild = 20261103030401452

// openWithOrphansAcrossTheUsageRebuild opens a database one migration before
// the usage rebuild, holding three orphaned rows, so Open applies the rebuild
// and starts the check.
func openWithOrphansAcrossTheUsageRebuild(t *testing.T) *Store {
	t.Helper()
	dir := t.TempDir()
	db := openMigratedDatabaseCopyAt(t, dir, versionBefore(t, usageRebuild), noForeignKeysDSN)
	mustExec(t, db, `INSERT INTO model_usage_events (binding_id, usage_source_id, provider_id, model_id, usage_measurement_kind, source_event_key)
		VALUES (404, 404, 'openai', 'gpt-5', 'unknown', 'event-404')`)
	mustExec(t, db, `INSERT INTO pr_checks (pr_url, name, commit_hash, created_at) VALUES ('https://github.com/o/r/pull/404', 'ci', 'abc', CURRENT_TIMESTAMP)`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open must not refuse a database with orphaned rows: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

// Orphaned rows are reported, never a reason to refuse the open.
func TestOpenReportsRowsLeftWithoutAParentAfterMigrating(t *testing.T) {
	store := openWithOrphansAcrossTheUsageRebuild(t)
	// The check reads every table, not only the ones the rebuild wrote.
	want := []ForeignKeyViolation{
		{Table: "model_usage_events", Parent: "usage_bindings", Rows: 1},
		{Table: "model_usage_events", Parent: "usage_sources", Rows: 1},
		{Table: "pr_checks", Parent: "pr", Rows: 1},
	}

	reported := make(chan []ForeignKeyViolation, 1)
	store.SetForeignKeyViolationObserver(func(found []ForeignKeyViolation) { reported <- found })
	select {
	case found := <-reported:
		if !reflect.DeepEqual(found, want) {
			t.Fatalf("background check reported %+v, want %+v", found, want)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the open that applied the usage rebuild never reported the orphaned rows")
	}
}

// The daemon closes its telemetry sink after stopping the check, so no report
// may arrive once StopForeignKeyCheck returns.
func TestNoForeignKeyReportAfterTheCheckStops(t *testing.T) {
	store := openWithOrphansAcrossTheUsageRebuild(t)
	var stopped, late atomic.Bool
	store.SetForeignKeyViolationObserver(func([]ForeignKeyViolation) {
		if stopped.Load() {
			late.Store(true)
		}
	})
	store.StopForeignKeyCheck()
	stopped.Store(true)
	time.Sleep(time.Second)
	if late.Load() {
		t.Fatal("the check reported after StopForeignKeyCheck returned")
	}
}

func TestForeignKeyCheckSkipsMigrationsThatKeepForeignKeysOn(t *testing.T) {
	migrations := collectedMigrations(t)
	version := int64(0)
	for i := len(migrations) - 1; i > 0 && version == 0; i-- {
		if !foreignKeysOffMigrations[migrations[i].Version] {
			version = migrations[i].Version
		}
	}
	if gateAfterApplying(t, version) {
		t.Fatalf("migration %d keeps foreign keys on, but the check would run", version)
	}
}

func TestForeignKeyCheckRunsAfterAForeignKeysOffMigration(t *testing.T) {
	if !gateAfterApplying(t, usageRebuild) {
		t.Fatalf("migration %d turns foreign keys off, but the check would not run", usageRebuild)
	}
}

// gateAfterApplying applies version to a copy migrated to the one before it and
// reports whether Open would then check foreign keys.
func gateAfterApplying(t *testing.T, version int64) bool {
	t.Helper()
	db := openMigratedDatabaseCopy(t, versionBefore(t, version))
	before, err := migrationReceipts(db)
	if err != nil {
		t.Fatal(err)
	}
	func() {
		gooseMu.Lock()
		defer gooseMu.Unlock()
		goose.SetBaseFS(migrationsFS)
		goose.SetLogger(goose.NopLogger())
		if err := goose.SetDialect("sqlite3"); err != nil {
			t.Fatal(err)
		}
		if err := goose.UpTo(db, "migrations", version); err != nil {
			t.Fatalf("apply %d: %v", version, err)
		}
	}()
	check, err := appliedForeignKeysOffMigration(db, before)
	if err != nil {
		t.Fatal(err)
	}
	return check
}

func TestForeignKeysOffMigrationsAreListed(t *testing.T) {
	shipped := map[int64]bool{}
	for _, m := range collectedMigrations(t) {
		shipped[m.Version] = true
		src, err := fs.ReadFile(migrationsFS, "migrations/"+filepath.Base(m.Source))
		if err != nil {
			t.Fatal(err)
		}
		if off := turnsForeignKeysOff(string(src)); off != foreignKeysOffMigrations[m.Version] {
			t.Errorf("%s: turns foreign keys off = %v, listed in foreignKeysOffMigrations = %v", filepath.Base(m.Source), off, !off)
		}
	}
	for version := range foreignKeysOffMigrations {
		if !shipped[version] {
			t.Errorf("foreignKeysOffMigrations lists %d, which is not a shipped migration", version)
		}
	}
}

var (
	foreignKeysPragma = regexp.MustCompile(`(?i)\bpragma\s+(?:main\s*\.\s*)?(defer_foreign_keys|foreign_keys)\s*(?:=\s*|\(\s*)['"]?([^\s'");]*)`)
	lineComment       = regexp.MustCompile(`(?m)--.*$`)
	blockComment      = regexp.MustCompile(`(?s)/\*.*?\*/`)
)

// turnsForeignKeysOff reports whether a migration's Up SQL sets foreign_keys
// to anything but on, or sets defer_foreign_keys: turning deferral off inside
// a transaction drops the violations it counted.
func turnsForeignKeysOff(src string) bool {
	up := lineComment.ReplaceAllString(blockComment.ReplaceAllString(upSection(src), ""), "")
	for _, m := range foreignKeysPragma.FindAllStringSubmatch(up, -1) {
		if strings.EqualFold(m[1], "defer_foreign_keys") {
			return true
		}
		switch strings.ToLower(m[2]) {
		case "on", "1", "true", "yes":
			continue
		}
		return true
	}
	return false
}

// upSection returns a migration's SQL before its Down annotation. Like goose,
// it reads an annotation only from a whole line starting with "--".
func upSection(src string) string {
	offset := 0
	for _, line := range strings.SplitAfter(src, "\n") {
		text := strings.TrimRight(line, "\r\n")
		if strings.HasPrefix(text, "--") && strings.Contains(text, "+goose") {
			annotation := strings.Replace(strings.ReplaceAll(text, "--", ""), "+goose", "", 1)
			if strings.EqualFold(strings.TrimSpace(annotation), "down") {
				return src[:offset]
			}
		}
		offset += len(line)
	}
	return src
}

func TestTurnsForeignKeysOff(t *testing.T) {
	for _, tc := range []struct {
		sql string
		off bool
	}{
		{"PRAGMA foreign_keys=OFF;", true},
		{"pragma main.foreign_keys = 'off';", true},
		{"PRAGMA foreign_keys(0);", true},
		{"PRAGMA foreign_keys = 00;", true},
		{"PRAGMA defer_foreign_keys = OFF;", true},
		{"PRAGMA foreign_keys = ON;", false},
		{"PRAGMA foreign_keys;", false},
		{"PRAGMA foreign_key_check;", false},
		{"-- PRAGMA foreign_keys=OFF;\nSELECT 1;", false},
		{"/* PRAGMA foreign_keys=OFF; */ SELECT 1;", false},
		{"-- +goose Up\nSELECT 1;\n-- +goose Down\nPRAGMA foreign_keys=OFF;", false},
		{"-- +goose Up\nSELECT 1; -- +goose Down is below\nPRAGMA foreign_keys=OFF;", true},
	} {
		if got := turnsForeignKeysOff(tc.sql); got != tc.off {
			t.Errorf("turnsForeignKeysOff(%q) = %v, want %v", tc.sql, got, tc.off)
		}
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
