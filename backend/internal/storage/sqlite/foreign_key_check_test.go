package sqlite

import (
	"context"
	"database/sql"
	"io/fs"
	"reflect"
	"regexp"
	"sort"
	"testing"
	"time"

	"github.com/pressly/goose/v3"

	sqlitestore "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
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

// usageRebuild turns foreign keys off to rebuild usage_bindings and
// usage_sources; model_usage_events references both and is not rebuilt.
const usageRebuild = 20261103030401452

// Orphaned rows are reported, never a reason to refuse the open.
func TestOpenReportsRowsLeftWithoutAParentAfterMigrating(t *testing.T) {
	dir := t.TempDir()
	db := openMigratedDatabaseCopyAt(t, dir, versionBefore(t, usageRebuild), noForeignKeysDSN)
	mustExec(t, db, `INSERT INTO model_usage_events (binding_id, usage_source_id, provider_id, model_id, usage_measurement_kind, source_event_key)
		VALUES (404, 404, 'openai', 'gpt-5', 'unknown', 'event-404')`)
	// No migration since rewrote pr or pr_checks, so this one is not checked.
	mustExec(t, db, `INSERT INTO pr_checks (pr_url, name, commit_hash, created_at) VALUES ('https://github.com/o/r/pull/404', 'ci', 'abc', CURRENT_TIMESTAMP)`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open must not refuse a database with orphaned rows: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	want := []ForeignKeyViolation{
		{Table: "model_usage_events", Parent: "usage_bindings", Rows: 1},
		{Table: "model_usage_events", Parent: "usage_sources", Rows: 1},
	}

	reported := make(chan []ForeignKeyViolation, 1)
	store.SetForeignKeyViolationObserver(func(found []ForeignKeyViolation) { reported <- found })
	select {
	case found := <-reported:
		if !reflect.DeepEqual(found, want) {
			t.Fatalf("background check reported %+v, want %+v", found, want)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the open that rebuilt the usage tables never reported the orphaned usage event")
	}

	all, err := store.ForeignKeyViolations(context.Background())
	if err != nil || len(all) != 3 {
		t.Fatalf("ForeignKeyViolations = %+v, %v; want the usage event's two and pr_checks' one", all, err)
	}
}

func TestForeignKeyCheckSkipsMigrationsThatKeepForeignKeysOn(t *testing.T) {
	version := newestMigration(t, func(writes migrationWrites) bool { return !writes.foreignKeysOff })
	db := openMigratedDatabaseCopy(t, versionBefore(t, version))
	scope, check := foreignKeyScopeOfMigration(t, db, version)
	if check {
		t.Fatalf("migration %d keeps foreign keys on, but the check would read %+v", version, scope)
	}
}

func TestForeignKeyCheckAfterARebuildReadsItsTablesAndTheirChildren(t *testing.T) {
	db := openMigratedDatabaseCopy(t, versionBefore(t, usageRebuild))
	scope, check := foreignKeyScopeOfMigration(t, db, usageRebuild)
	if !check || scope.All {
		t.Fatalf("scope after the usage rebuild = %+v (check %v), want its tables", scope, check)
	}
	checked := map[string]bool{}
	for _, table := range scope.Tables {
		checked[table] = true
	}
	for _, table := range []string{"usage_bindings", "usage_sources", "model_usage_events"} {
		if !checked[table] {
			t.Errorf("scope %v leaves out %s", scope.Tables, table)
		}
	}
	for _, table := range []string{"pr_checks", "conversation_provider_events"} {
		if checked[table] {
			t.Errorf("scope %v reads %s, which the rebuild cannot orphan", scope.Tables, table)
		}
	}
}

// Every shipped migration that turns foreign keys off, and every trigger, must
// be understood, or the check after it falls back to reading every table.
func TestShippedForeignKeyOffMigrationsAreUnderstood(t *testing.T) {
	entries, err := fs.ReadDir(migrationsFS, "migrations")
	if err != nil {
		t.Fatal(err)
	}
	off := 0
	for _, entry := range entries {
		src, err := fs.ReadFile(migrationsFS, "migrations/"+entry.Name())
		if err != nil {
			t.Fatal(err)
		}
		writes := readMigrationWrites(string(src))
		up := lineComment.ReplaceAllString(upSection(string(src)), "")
		if mentions := foreignKeysOffSQL.MatchString(up); mentions != writes.foreignKeysOff {
			t.Errorf("%s: foreign keys off = %v, but its Up SQL says otherwise", entry.Name(), writes.foreignKeysOff)
		}
		for _, trigger := range writes.triggers {
			if on, _, ok := triggerWrites(trigger); !ok {
				t.Errorf("%s: trigger on %q not understood: %s", entry.Name(), on, trigger)
			}
		}
		if !writes.foreignKeysOff {
			continue
		}
		off++
		if !writes.understood || len(writes.tables) == 0 {
			t.Errorf("%s turns foreign keys off, but its writes are not understood (understood %v, tables %v)", entry.Name(), writes.understood, writes.tables)
		}
	}
	if off == 0 {
		t.Fatal("no shipped migration turns foreign keys off; the reader is not finding them")
	}

	versions := shippedVersions(t)
	triggers, err := schemaTriggers(openMigratedDatabaseCopy(t, versions[len(versions)-1]))
	if err != nil {
		t.Fatal(err)
	}
	for _, trigger := range triggers {
		if on, _, ok := triggerWrites(trigger); !ok {
			t.Errorf("trigger on %q not understood: %s", on, trigger)
		}
	}
}

func TestReadMigrationWrites(t *testing.T) {
	writes := readMigrationWrites(`-- +goose Up
PRAGMA foreign_keys = 'off';
CREATE TABLE "a_next" (id TEXT, note TEXT DEFAULT 'x; DROP TABLE nope');
INSERT OR REPLACE INTO main.a_next SELECT * FROM a;
DROP TABLE IF EXISTS a;
ALTER TABLE a_next RENAME TO a;
UPDATE b SET state = CASE WHEN state = 'x' THEN 'y' ELSE state END;
CREATE TRIGGER a_audit AFTER INSERT ON a BEGIN
    UPDATE c SET n = CASE WHEN NEW.id = '' THEN 0 ELSE 1 END;
    INSERT INTO d (id) VALUES (NEW.id);
END;
-- +goose Down
DELETE FROM e;
`)
	if !writes.foreignKeysOff || !writes.understood {
		t.Fatalf("writes = %+v", writes)
	}
	if want := []string{"a_next", "a_next", "a", "a_next", "a", "b"}; !reflect.DeepEqual(writes.tables, want) {
		t.Fatalf("tables = %v, want %v", writes.tables, want)
	}
	if len(writes.triggers) != 1 {
		t.Fatalf("triggers = %q", writes.triggers)
	}
	on, triggered, ok := triggerWrites(writes.triggers[0])
	if !ok || on != "a" || !reflect.DeepEqual(triggered, []string{"c", "d"}) {
		t.Fatalf("trigger = %q %v %v", on, triggered, ok)
	}

	if writes := readMigrationWrites("PRAGMA foreign_keys=OFF;\nWITH x AS (SELECT 1) DELETE FROM a;"); writes.understood {
		t.Fatalf("a statement the reader cannot follow must fall back to the full check: %+v", writes)
	}
	if writes := readMigrationWrites("PRAGMA foreign_keys=ON;\nDELETE FROM a;"); writes.foreignKeysOff {
		t.Fatalf("foreign keys stay on: %+v", writes)
	}
	// Goose reads annotations only from whole lines, so this Up section goes on.
	inline := readMigrationWrites("-- +goose Up\nSELECT 1; -- +goose Down is below\nPRAGMA foreign_keys=OFF;\nDELETE FROM a;\n--  +goose DOWN\nDELETE FROM b;\n")
	if !inline.foreignKeysOff || !reflect.DeepEqual(inline.tables, []string{"a"}) {
		t.Fatalf("an inline Down comment must not end the Up section: %+v", inline)
	}
	for _, tc := range []struct {
		pragma          string
		off, understood bool
	}{
		{"PRAGMA foreign_keys", false, true},
		{"PRAGMA foreign_keys = ON", false, true},
		{"PRAGMA main.foreign_keys(1)", false, true},
		{"PRAGMA main.foreign_keys = false", true, true},
		{"PRAGMA foreign_keys = 00", true, false},
		{"PRAGMA defer_foreign_keys = OFF", true, true},
		{"PRAGMA foreign_key_check", false, true},
	} {
		writes := readMigrationWrites(tc.pragma + ";\nDELETE FROM a;")
		if writes.foreignKeysOff != tc.off || writes.understood != tc.understood {
			t.Errorf("%s: off %v understood %v, want %v %v", tc.pragma, writes.foreignKeysOff, writes.understood, tc.off, tc.understood)
		}
	}
	if writes := readMigrationWrites("PRAGMA foreign_keys=OFF;\nINSERT INTO a VALUES ('unterminated);"); !writes.foreignKeysOff || writes.understood {
		t.Fatalf("an unterminated literal must fall back to the full check: %+v", writes)
	}
}

// A trigger an earlier migration in the same open created can fire during a
// later FK-off migration even when that migration drops it again.
func TestTriggersFromEveryAppliedMigrationCount(t *testing.T) {
	changed, triggers, ok := changesOfMigrations([]string{
		"-- +goose Up\nCREATE TRIGGER a_prune AFTER INSERT ON a BEGIN DELETE FROM p WHERE id = NEW.p_id; END;\n",
		"-- +goose NO TRANSACTION\n-- +goose Up\nPRAGMA foreign_keys=OFF;\nINSERT INTO a (p_id) VALUES (1);\nDROP TRIGGER a_prune;\nPRAGMA foreign_keys=ON;\n",
	})
	if !ok || !addTriggerWrites(changed, triggers) || !changed["p"] {
		t.Fatalf("changed = %v (ok %v), want p, which the earlier migration's trigger deletes from", changed, ok)
	}
}

func TestTriggerWritesCountAsChanged(t *testing.T) {
	changed := map[string]bool{"a": true}
	ok := addTriggerWrites(changed, []string{
		`CREATE TRIGGER b_to_c AFTER UPDATE ON b BEGIN DELETE FROM c WHERE id = OLD.id; END`,
		`CREATE TRIGGER a_to_b AFTER INSERT ON a BEGIN INSERT INTO b (id) VALUES (NEW.id); END`,
		`CREATE TRIGGER x_to_y AFTER INSERT ON x BEGIN INSERT INTO y (id) VALUES (NEW.id); END`,
	})
	if want := map[string]bool{"a": true, "b": true, "c": true}; !ok || !reflect.DeepEqual(changed, want) {
		t.Fatalf("changed = %v (ok %v), want %v", changed, ok, want)
	}
	if addTriggerWrites(map[string]bool{"a": true}, []string{
		`CREATE TRIGGER b_unknown AFTER INSERT ON b BEGIN WITH n AS (SELECT 1) SELECT 1; END`,
		`CREATE TRIGGER a_to_b AFTER INSERT ON a BEGIN INSERT INTO b (id) VALUES (NEW.id); END`,
	}) {
		t.Fatal("a trigger on a changed table that the reader cannot follow must fall back to the full check")
	}
}

var (
	lineComment       = regexp.MustCompile(`(?m)--.*$`)
	foreignKeysOffSQL = regexp.MustCompile(`(?i)\bpragma\s+(main\.)?foreign_keys\s*(=\s*|\(\s*)['"]?(off|0|false|no)\b`)
)

// foreignKeyScopeOfMigration applies version to db and returns what the check
// after it would read.
func foreignKeyScopeOfMigration(t *testing.T, db *sql.DB, version int64) (sqlitestore.ForeignKeyScope, bool) {
	t.Helper()
	before, err := migrationReceipts(db)
	if err != nil {
		t.Fatal(err)
	}
	triggers, err := schemaTriggers(db)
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
	scope, check, err := foreignKeyCheckAfterMigrating(db, before, triggers)
	if err != nil {
		t.Fatal(err)
	}
	return scope, check
}

func shippedVersions(t *testing.T) []int64 {
	t.Helper()
	files, err := migrationFiles()
	if err != nil {
		t.Fatal(err)
	}
	versions := make([]int64, 0, len(files))
	for version := range files {
		versions = append(versions, version)
	}
	sort.Slice(versions, func(i, j int) bool { return versions[i] < versions[j] })
	return versions
}

func versionBefore(t *testing.T, version int64) int64 {
	t.Helper()
	versions := shippedVersions(t)
	i := sort.Search(len(versions), func(i int) bool { return versions[i] >= version })
	if i == 0 || i == len(versions) || versions[i] != version {
		t.Fatalf("no shipped migration precedes %d", version)
	}
	return versions[i-1]
}

func newestMigration(t *testing.T, match func(migrationWrites) bool) int64 {
	t.Helper()
	files, err := migrationFiles()
	if err != nil {
		t.Fatal(err)
	}
	versions := shippedVersions(t)
	for i := len(versions) - 1; i > 0; i-- {
		src, err := fs.ReadFile(migrationsFS, "migrations/"+files[versions[i]])
		if err != nil {
			t.Fatal(err)
		}
		if match(readMigrationWrites(string(src))) {
			return versions[i]
		}
	}
	t.Fatal("no shipped migration matches")
	return 0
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
