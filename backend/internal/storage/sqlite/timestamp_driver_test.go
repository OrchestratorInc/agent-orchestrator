package sqlite

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLegacyTimestampReadsPreserveTypesAndInstants(t *testing.T) {
	db, err := sql.Open("ao-sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	const bad = "2026-10-21 18:15:40.123456789 +0200 +0200 m=+5.31"
	_, err = db.Exec(`CREATE TABLE sample(at TIMESTAMP,plain TEXT,blob TIMESTAMP,missing TIMESTAMP); INSERT INTO sample VALUES (?,?,X'2B30323030',NULL)`, bad, bad)
	if err != nil {
		t.Fatal(err)
	}
	check := func(row *sql.Row) {
		t.Helper()
		var at time.Time
		var plain string
		var blob []byte
		var missing sql.NullTime
		if err := row.Scan(&at, &plain, &blob, &missing); err != nil {
			t.Fatal(err)
		}
		if want := time.Date(2026, 10, 21, 16, 15, 40, 123456789, time.UTC); !at.Equal(want) {
			t.Fatalf("got %v, want %v", at, want)
		}
		if plain != bad || string(blob) != "+0200" || missing.Valid {
			t.Fatalf("changed non-time values: %q %q %v", plain, blob, missing)
		}
	}
	const query = `SELECT at,plain,blob,missing FROM sample`
	check(db.QueryRow(query))
	stmt, err := db.PrepareContext(context.Background(), query)
	if err != nil {
		t.Fatal(err)
	}
	defer stmt.Close()
	check(stmt.QueryRowContext(context.Background()))
	rows, err := db.Query(query)
	if err != nil {
		t.Fatal(err)
	}
	types, err := rows.ColumnTypes()
	defer rows.Close()
	if err != nil || types[0].DatabaseTypeName() != "TIMESTAMP" || types[1].DatabaseTypeName() != "TEXT" {
		t.Fatalf("metadata: %v %v", types, err)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var cancelled time.Time
	if err := db.QueryRowContext(ctx, `SELECT at FROM sample`).Scan(&cancelled); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled query: %v", err)
	}
}

func TestLegacyTimestampReadsMatchDriverLayouts(t *testing.T) {
	cases := []struct {
		value string
		want  time.Time
	}{
		{"2026-10-21 18:15:40.123456789+02:00", time.Date(2026, 10, 21, 16, 15, 40, 123456789, time.UTC)},
		{"2026-10-21T18:15:40.123456789+02:00", time.Date(2026, 10, 21, 16, 15, 40, 123456789, time.UTC)},
		{"2026-10-21 10:45:40.123456789-05:30", time.Date(2026, 10, 21, 16, 15, 40, 123456789, time.UTC)},
		{"2026-10-21 16:15:40.123456789", time.Date(2026, 10, 21, 16, 15, 40, 123456789, time.UTC)},
		{"2026-10-21T16:15:40.123456789", time.Date(2026, 10, 21, 16, 15, 40, 123456789, time.UTC)},
		{"2026-10-21 16:15:40Z", time.Date(2026, 10, 21, 16, 15, 40, 0, time.UTC)},
		{"2026-10-21 16:15", time.Date(2026, 10, 21, 16, 15, 0, 0, time.UTC)},
		{"2026-10-21T16:15", time.Date(2026, 10, 21, 16, 15, 0, 0, time.UTC)},
		{"2026-10-21 16:15Z", time.Date(2026, 10, 21, 16, 15, 0, 0, time.UTC)},
		{"2026-10-21", time.Date(2026, 10, 21, 0, 0, 0, 0, time.UTC)},
	}
	for _, driverName := range []string{"sqlite", "ao-sqlite"} {
		t.Run(driverName, func(t *testing.T) {
			db, err := sql.Open(driverName, ":memory:")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			db.SetMaxOpenConns(1)
			if _, err := db.Exec(`CREATE TABLE layouts(at TIMESTAMP, plain TEXT)`); err != nil {
				t.Fatal(err)
			}
			for _, tc := range cases {
				if _, err := db.Exec(`INSERT INTO layouts(at,plain) VALUES(?,?)`, tc.value, tc.value); err != nil {
					t.Fatal(err)
				}
				var at time.Time
				var plain string
				if err := db.QueryRow(`SELECT at,plain FROM layouts WHERE plain=?`, tc.value).Scan(&at, &plain); err != nil {
					t.Fatalf("scan %q: %v", tc.value, err)
				}
				if !at.Equal(tc.want) || plain != tc.value {
					t.Errorf("%q: got %v and %q; want %v and unchanged text", tc.value, at, plain, tc.want)
				}
			}
		})
	}
}

func TestRepairNormalizesHistoricalLocalEncodings(t *testing.T) {
	db := openRepairDB(t)
	for i, value := range []string{"2026-10-21 18:15:40.123456789 +0200 CEST", "2026-10-21 21:45:40.123456789 +0530 IST m=+5.31", "2026-10-21T18:15:40.123456789+02:00"} {
		if _, err := db.Exec(`INSERT INTO repair_times(id,at) VALUES (?,?)`, i, value); err != nil {
			t.Fatal(err)
		}
	}
	if err := repairTimestamps(context.Background(), db); err != nil {
		t.Fatal(err)
	}
	rows, err := db.Query(`SELECT CAST(at AS TEXT) FROM repair_times`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var got string
		if err := rows.Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != "2026-10-21 16:15:40.123456789 +0000 UTC" {
			t.Fatalf("historical time: %q", got)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
}

type countingConn struct {
	sqliteConn
	prepared, closed *int
}

func (c countingConn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	s, err := c.sqliteConn.PrepareContext(ctx, q)
	if err != nil {
		return nil, err
	}
	*c.prepared++
	return countingStmt{s.(sqliteStmt), c.closed}, nil
}

type countingStmt struct {
	sqliteStmt
	closed *int
}

func (s countingStmt) Close() error {
	*s.closed++
	return s.sqliteStmt.Close()
}

func TestStatementCacheIsBoundedAndClosesWithItsConnection(t *testing.T) {
	base, err := sql.Open("sqlite", "")
	if err != nil {
		t.Fatal(err)
	}
	defer base.Close()
	raw, err := base.Driver().Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	var prepared, closed int
	conn := &timestampConn{sqliteConn: countingConn{raw.(sqliteConn), &prepared, &closed}, statements: map[string]*cachedStatement{}}
	ctx := context.Background()
	exec := func(q string, args ...driver.NamedValue) {
		t.Helper()
		if _, err := conn.ExecContext(ctx, q, args); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	exec(`CREATE TABLE sample(id INTEGER PRIMARY KEY, name TEXT)`)
	exec(`PRAGMA user_version = 3`)
	exec(`INSERT INTO sample(id, name) VALUES (0, '` + strings.Repeat("x", statementCacheMaxSQL) + `')`)
	if prepared != 0 || len(conn.statements) != 0 {
		t.Fatalf("DDL, PRAGMA or oversized SQL was cached: prepared=%d cached=%d", prepared, len(conn.statements))
	}
	for range 2 {
		exec(`DELETE FROM sample; INSERT INTO sample(id, name) VALUES (11, 'script')`)
	}
	for i := 1; i <= 10; i++ {
		exec(`INSERT INTO sample(id, name) VALUES (?, ?)`, driver.NamedValue{Ordinal: 1, Value: int64(i)}, driver.NamedValue{Ordinal: 2, Value: "n"})
	}
	if prepared != 2 {
		t.Fatalf("a script run twice and 10 identical inserts prepared %d statements, want 2", prepared)
	}
	if _, err := conn.ExecContext(ctx, `INSERT INTO sample(id, name) VALUES (?, ?)`, []driver.NamedValue{{Ordinal: 1, Value: int64(1)}, {Ordinal: 2, Value: "dup"}}); err == nil {
		t.Fatal("duplicate key was accepted")
	}
	if len(conn.statements) != 1 || closed != 1 {
		t.Fatalf("failed statement stayed cached: cached=%d closed=%d", len(conn.statements), closed)
	}
	for i := 0; i < statementCacheLimit+50; i++ {
		rows, err := conn.QueryContext(ctx, fmt.Sprintf(`SELECT count(*) + %d FROM sample`, i), nil)
		if err != nil {
			t.Fatal(err)
		}
		dest := make([]driver.Value, 1)
		if err := rows.Next(dest); err != nil || dest[0] != int64(11+i) {
			t.Fatalf("query %d: %v %v", i, dest[0], err)
		}
		if err := rows.Close(); err != nil {
			t.Fatal(err)
		}
		if len(conn.statements) > statementCacheLimit {
			t.Fatalf("cache holds %d statements, limit %d", len(conn.statements), statementCacheLimit)
		}
	}
	if open := prepared - closed; len(conn.statements) != statementCacheLimit || open != statementCacheLimit {
		t.Fatalf("cached=%d open=%d, want both %d", len(conn.statements), open, statementCacheLimit)
	}
	if _, ok := conn.statements[`SELECT count(*) + 0 FROM sample`]; ok {
		t.Fatal("oldest statement was not the one evicted")
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	if prepared != closed {
		t.Fatalf("connection closed with %d of %d statements still open", prepared-closed, prepared)
	}
}

func TestStatementCacheNeverSharesAStatementWithOpenRows(t *testing.T) {
	base, err := sql.Open("sqlite", "")
	if err != nil {
		t.Fatal(err)
	}
	defer base.Close()
	raw, err := base.Driver().Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	var prepared, closed int
	conn := &timestampConn{sqliteConn: countingConn{raw.(sqliteConn), &prepared, &closed}, statements: map[string]*cachedStatement{}}
	defer conn.Close()
	ctx := context.Background()
	if _, err := conn.ExecContext(ctx, `CREATE TABLE sample(id INTEGER PRIMARY KEY); INSERT INTO sample VALUES (1),(2),(3)`, nil); err != nil {
		t.Fatal(err)
	}
	const query = `SELECT id FROM sample WHERE id >= ? ORDER BY id`
	from := func(id int64) []driver.NamedValue { return []driver.NamedValue{{Ordinal: 1, Value: id}} }
	next := func(rows driver.Rows) any {
		t.Helper()
		dest := make([]driver.Value, 1)
		if err := rows.Next(dest); errors.Is(err, io.EOF) {
			return nil
		} else if err != nil {
			t.Fatal(err)
		}
		return dest[0]
	}
	outer, err := conn.QueryContext(ctx, query, from(1))
	if err != nil {
		t.Fatal(err)
	}
	if got := next(outer); got != int64(1) {
		t.Fatalf("outer first row = %v", got)
	}
	inner, err := conn.QueryContext(ctx, query, from(3))
	if err != nil {
		t.Fatal(err)
	}
	if got := next(inner); got != int64(3) {
		t.Fatalf("inner first row = %v", got)
	}
	if got := next(outer); got != int64(2) {
		t.Fatalf("outer second row = %v: the inner query moved the outer cursor", got)
	}
	if got := next(inner); got != nil {
		t.Fatalf("inner second row = %v, want end", got)
	}
	if err := inner.Close(); err != nil {
		t.Fatal(err)
	}
	if got := next(outer); got != int64(3) {
		t.Fatalf("outer third row = %v", got)
	}
	if !conn.statements[query].inUse || prepared != 1 {
		t.Fatalf("open rows not held: inUse=%v prepared=%d", conn.statements[query].inUse, prepared)
	}
	if err := outer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := outer.Close(); err != nil {
		t.Fatal(err)
	}
	again, err := conn.QueryContext(ctx, query, from(2))
	if err != nil {
		t.Fatal(err)
	}
	if got := next(again); got != int64(2) || prepared != 1 {
		t.Fatalf("reuse after close: row=%v prepared=%d", got, prepared)
	}
	if err := again.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestStatementCacheFollowsSchemaChanges(t *testing.T) {
	dsn := "file:" + filepath.Join(t.TempDir(), "schema.db") + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)"
	open := func() *sql.DB {
		t.Helper()
		db, err := sql.Open("ao-sqlite", dsn)
		if err != nil {
			t.Fatal(err)
		}
		db.SetMaxOpenConns(1)
		t.Cleanup(func() { _ = db.Close() })
		return db
	}
	warm, other := open(), open()
	exec := func(db *sql.DB, q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	columns := func() []string {
		t.Helper()
		rows, err := warm.Query(`SELECT * FROM sample ORDER BY id`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		names, err := rows.Columns()
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			values := make([]any, len(names))
			for i := range values {
				values[i] = new(any)
			}
			if err := rows.Scan(values...); err != nil {
				t.Fatal(err)
			}
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return names
	}
	const insert = `INSERT INTO sample(id) VALUES (?)`
	exec(other, `CREATE TABLE sample(id INTEGER PRIMARY KEY); CREATE TABLE audit(id INTEGER)`)
	exec(warm, insert, 1)
	exec(warm, insert, 2)
	if got := columns(); len(got) != 1 {
		t.Fatalf("columns before migration: %v", got)
	}
	columns()
	exec(other, `ALTER TABLE sample ADD COLUMN added_at TIMESTAMP`)
	exec(other, `CREATE TRIGGER sample_audit AFTER INSERT ON sample BEGIN INSERT INTO audit VALUES (NEW.id); END`)
	exec(other, `UPDATE sample SET added_at = '2026-10-21 18:15:40.123456789 +0200 +0200 m=+5.31' WHERE id = 1`)
	if got := columns(); len(got) != 2 || got[1] != "added_at" {
		t.Fatalf("warm SELECT * missed the new column: %v", got)
	}
	var at time.Time
	if err := warm.QueryRow(`SELECT added_at FROM sample WHERE id = 1`).Scan(&at); err != nil || !at.Equal(time.Date(2026, 10, 21, 16, 15, 40, 123456789, time.UTC)) {
		t.Fatalf("legacy time through a new column: %v %v", at, err)
	}
	exec(warm, insert, 3)
	var audited int
	if err := warm.QueryRow(`SELECT count(*) FROM audit WHERE id = 3`).Scan(&audited); err != nil || audited != 1 {
		t.Fatalf("warm insert skipped a trigger created after it was prepared: %d %v", audited, err)
	}
	exec(other, `DROP TABLE sample`)
	if _, err := warm.Exec(insert, 4); err == nil {
		t.Fatal("insert into a dropped table succeeded")
	}
	exec(other, `CREATE TABLE sample(id INTEGER PRIMARY KEY, a TEXT, b TEXT)`)
	exec(warm, insert, 5)
	if got := columns(); len(got) != 3 {
		t.Fatalf("columns after the table was recreated: %v", got)
	}
}
