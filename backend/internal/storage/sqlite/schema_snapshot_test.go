//go:build !race

package sqlite

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSchemaSnapshotIsCurrent(t *testing.T) {
	built, err := BuildSchemaSnapshot(context.Background())
	if err != nil {
		t.Fatalf("build schema snapshot: %v", err)
	}
	if string(built) != schemaSnapshot {
		t.Fatal("schema_snapshot.sql does not match migrations/: run `npm run sqlite:snapshot` from the repo root and commit the result")
	}
}

func TestSnapshotDatabaseEqualsFullReplay(t *testing.T) {
	started := time.Now().UTC()

	replayDir := t.TempDir()
	openAndSettle(t, replayDir, timestampOpenOptions{replayMigrations: true})
	replayed := describeDatabase(t, replayDir)

	snapshotDir := t.TempDir()
	if !createTestDatabaseFromSnapshot(t, snapshotDir) {
		t.Fatal("the snapshot was not applied to a new database")
	}
	openAndSettle(t, snapshotDir, timestampOpenOptions{})
	fromSnapshot := describeDatabase(t, snapshotDir)
	requireSameDatabase(t, replayed, fromSnapshot, started)

	t.Run("an interrupted creation is retried", func(t *testing.T) {
		crashedDir := crashWhileCreatingFromSnapshot(t)
		openAndSettle(t, crashedDir, timestampOpenOptions{})
		requireSameDatabase(t, replayed, describeDatabase(t, crashedDir), started)
	})
}

func TestSchemaSnapshotLeavesExistingDatabaseAlone(t *testing.T) {
	foreign := t.TempDir()
	db, err := sql.Open("sqlite", databaseURI(foreign)+pragmas)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.Exec(`CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('keep')`); err != nil {
		t.Fatalf("seed: %v", err)
	}
	for name, db := range map[string]*sql.DB{
		"a database with one unrelated table":   db,
		"a database from an earlier AO version": openMigratedDatabaseCopy(t, 214),
	} {
		t.Run(name, func(t *testing.T) {
			before := schemaFingerprint(t, db)
			created, err := createFromSnapshot(context.Background(), db, schemaSnapshot)
			if err != nil {
				t.Fatalf("createFromSnapshot: %v", err)
			}
			if created {
				t.Fatal("the snapshot was applied to a database that already had a schema")
			}
			if after := schemaFingerprint(t, db); !slices.EqualFunc(before, after, slices.Equal[[]string]) {
				t.Fatalf("schema changed:\nbefore %v\nafter  %v", before, after)
			}
		})
	}
	var body string
	if err := db.QueryRow(`SELECT body FROM notes`).Scan(&body); err != nil || body != "keep" {
		t.Fatalf("notes row = %q, %v; want it untouched", body, err)
	}
}

func schemaFingerprint(t *testing.T, db *sql.DB) [][]string {
	t.Helper()
	rows, err := queryStrings(context.Background(), db, `
SELECT type, name, sql, (SELECT schema_version FROM pragma_schema_version), (SELECT auto_vacuum FROM pragma_auto_vacuum)
FROM sqlite_master ORDER BY rowid`)
	if err != nil {
		t.Fatalf("read schema: %v", err)
	}
	return rows
}

func openAndSettle(t *testing.T, dir string, opts timestampOpenOptions) {
	t.Helper()
	repaired := make(chan struct{})
	opts.fenceBudget, opts.repairDone = timestampFenceTimeout, repaired
	store, err := openWithTimestampOptions(dir, opts)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	select {
	case <-repaired:
	case <-time.After(30 * time.Second):
		t.Error("timestamp repair never finished")
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
}

func createTestDatabaseFromSnapshot(t *testing.T, dir string) bool {
	t.Helper()
	db, err := sql.Open("ao-sqlite", databaseURI(dir)+pragmas)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer func() { _ = db.Close() }()
	created, err := createFromSnapshot(context.Background(), db, schemaSnapshot)
	if err != nil {
		t.Fatalf("createFromSnapshot: %v", err)
	}
	return created
}

// crashWhileCreatingFromSnapshot returns the files a process killed before the snapshot's COMMIT leaves behind.
func crashWhileCreatingFromSnapshot(t *testing.T) string {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sql.Open("ao-sqlite", databaseURI(dir)+pragmas)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer func() { _ = db.Close() }()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("conn: %v", err)
	}
	defer func() { _ = conn.Close() }()
	setup, body, _ := strings.Cut(schemaSnapshot, snapshotTransactionMarker)
	tablesAndRows := body[:strings.Index(body, "\nCREATE INDEX ")+1]
	wal := filepath.Join(dir, "ao.db-wal")
	for _, statement := range []string{setup, "PRAGMA cache_size = 1", "BEGIN IMMEDIATE", tablesAndRows} {
		if _, err := conn.ExecContext(ctx, statement); err != nil {
			t.Fatalf("exec %.40q: %v", statement, err)
		}
	}
	if info, err := os.Stat(wal); err != nil || info.Size() < 64<<10 {
		t.Fatalf("stat -wal = %v, %v; want uncommitted pages spilled into it", info, err)
	}
	crashed := t.TempDir()
	for _, name := range []string{"ao.db", "ao.db-wal"} {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if err := os.WriteFile(filepath.Join(crashed, name), data, 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	return crashed
}

func describeDatabase(t *testing.T, dir string) map[string][][]string {
	t.Helper()
	ctx := context.Background()
	db, err := sql.Open("sqlite", plainDSN(dir))
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer func() { _ = db.Close() }()
	described := map[string][][]string{}
	read := func(key, query string, args ...any) [][]string {
		rows, err := queryStrings(ctx, db, query, args...)
		if err != nil {
			t.Fatalf("describe %s: %v", key, err)
		}
		described[key] = rows
		return rows
	}
	read("pragmas", `SELECT * FROM pragma_user_version, pragma_application_id, pragma_auto_vacuum, pragma_page_size, pragma_encoding, pragma_journal_mode`)
	read("schema", `SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`)
	// Open creates each table's three ao_timestamp_* triggers in map order, after the migrations.
	read("index and trigger order per table", `
SELECT type, tbl_name, name FROM sqlite_master
WHERE type IN ('index', 'trigger') AND name NOT GLOB 'ao_timestamp_*' ORDER BY type, tbl_name, rowid`)
	for _, table := range read("tables", `SELECT name, type, ncol, wr, strict FROM pragma_table_list WHERE schema = 'main' AND name <> 'sqlite_schema' ORDER BY name`) {
		name, kind, withoutRowid := table[0], table[1], table[3] == "1"
		read("foreign keys of "+name, `SELECT * FROM pragma_foreign_key_list(?)`, name)
		for _, index := range read("indexes of "+name, `SELECT * FROM pragma_index_list(?)`, name) {
			read("index "+index[1], `SELECT * FROM pragma_index_xinfo(?)`, index[1])
		}
		var selected []string
		if kind != "view" && !withoutRowid {
			selected = append(selected, "rowid")
		}
		for _, column := range read("columns of "+name, `SELECT * FROM pragma_table_xinfo(?)`, name) {
			if column[6] != "1" {
				selected = append(selected, "quote("+quoteIdentifier(column[1])+")")
			}
		}
		order := make([]string, len(selected))
		for i := range selected {
			order[i] = quoteIdentifier(strings.Repeat("c", i+1))
			selected[i] += " AS " + order[i]
		}
		read("rows of "+name, "SELECT "+strings.Join(selected, ", ")+" FROM "+quoteIdentifier(name)+" ORDER BY "+strings.Join(order, ", "))
	}
	return described
}

var writtenAt = regexp.MustCompile(`^'(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?Z?'$`)

func requireSameDatabase(t *testing.T, want, got map[string][][]string, started time.Time) {
	t.Helper()
	writtenDuringTest := func(value string) bool {
		match := writtenAt.FindStringSubmatch(value)
		if match == nil {
			return false
		}
		at, err := time.Parse(time.DateTime, match[1]+" "+match[2])
		return err == nil && !at.Before(started.Truncate(time.Second)) && !at.After(time.Now().UTC())
	}
	for key := range got {
		if _, ok := want[key]; !ok {
			t.Errorf("%s: only the snapshot database has it", key)
		}
	}
	for key, wantRows := range want {
		gotRows := got[key]
		if len(gotRows) != len(wantRows) {
			t.Errorf("%s: %d rows, want %d\n got %v\nwant %v", key, len(gotRows), len(wantRows), gotRows, wantRows)
			continue
		}
		for r, wantRow := range wantRows {
			for c, wantCell := range wantRow {
				gotCell := gotRows[r][c]
				if gotCell == wantCell || writtenDuringTest(gotCell) && writtenDuringTest(wantCell) {
					continue
				}
				if key == "rows of session_search_owner" {
					// Open gives every database its own random token.
					continue
				}
				t.Errorf("%s row %d column %d: %s, want %s", key, r, c, gotCell, wantCell)
			}
		}
	}
}
