package store_test

// Property tests for stored times. The driver stores a time.Time as the text of
// its String(), so a writer in any zone but UTC produced text that either could
// not be scanned back or sorted wrongly in SQL. That was fixed four times:
// 198b79757c (#215), 9ade3cda73 (#3900, an agent switch stranded because
// "+0800 CST" text sorted above a later UTC instant), d4dd679278 (#7037; #7026
// and #6890, "+0530 +0530" text that broke every query on the table), and
// cc9ba9bebb (#8565). The inputs under testdata/fuzz are the ones the fuzzer
// found on the parents of d4dd679278 and 9ade3cda73.

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
	_ "time/tzdata"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// fuzzZoneNames are zones a writer can stamp a time in: named zones, zones
// whose abbreviation is a numeric offset, and (past the end of the list) the
// nameless zone time.Parse makes for an RFC 3339 offset the daemon is not in.
var fuzzZoneNames = []string{
	"UTC", "Europe/Rome", "America/New_York", "Asia/Kolkata", "Asia/Kathmandu",
	"America/St_Johns", "Pacific/Kiritimati", "Asia/Colombo", "Asia/Tehran",
	"Asia/Shanghai", "Asia/Dubai", "America/Sao_Paulo", "Pacific/Chatham",
}

func fuzzZone(t testing.TB, sel uint8, offsetMinutes int16) *time.Location {
	if int(sel) < len(fuzzZoneNames) {
		loc, err := time.LoadLocation(fuzzZoneNames[sel])
		if err != nil {
			t.Fatal(err)
		}
		return loc
	}
	return time.FixedZone("", int(offsetMinutes)%(14*60+1)*60) // -14:00 .. +14:00
}

func posMod(v, m int64) int64 {
	v %= m
	if v < 0 {
		v += m
	}
	return v
}

// fuzzInstants turns fuzz input into two instants between 1970 and 2200, the
// second strictly later by up to 48 hours, each in its own zone.
func fuzzInstants(t testing.TB, sec, nsec int64, z1 uint8, off1 int16, deltaNs int64, z2 uint8, off2 int16) (time.Time, time.Time) {
	base := time.Unix(posMod(sec, 7258118400), posMod(nsec, 1e9))
	earlier := base.In(fuzzZone(t, z1, off1))
	later := base.Add(time.Duration(1 + posMod(deltaNs, int64(48*time.Hour)))).In(fuzzZone(t, z2, off2))
	return earlier, later
}

// openTimeProbeDB opens dir's ao.db with the named driver. The plain "sqlite"
// driver binds a time.Time as its String() text, as every writer did before the
// store normalized times; "ao-sqlite" is the store's own driver.
func openTimeProbeDB(t testing.TB, dir, driverName, pragmas string) *sql.DB {
	t.Helper()
	// Escape the path: t.TempDir keeps characters such as "#" that would start a
	// URI fragment.
	uri := url.URL{Path: filepath.Join(dir, "ao.db")}
	db, err := sql.Open(driverName, "file:"+uri.EscapedPath()+pragmas)
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

type timeColumn struct{ table, column string }

// timeColumns lists every column whose declared type makes the store's driver
// read it as a time.
func timeColumns(t testing.TB, db *sql.DB, onlyTable string) []timeColumn {
	t.Helper()
	rows, err := db.Query(`
SELECT m.name, c.name
FROM sqlite_master m, pragma_table_xinfo(m.name) c
WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND m.sql NOT LIKE 'CREATE VIRTUAL%'
  AND upper(c.type) IN ('TIMESTAMP', 'DATETIME', 'DATE') AND c.hidden = 0
  AND (?1 = '' OR m.name = ?1)
ORDER BY m.name, c.cid`, onlyTable)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []timeColumn
	for rows.Next() {
		var c timeColumn
		if err := rows.Scan(&c.table, &c.column); err != nil {
			t.Fatal(err)
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func storedText(t testing.TB, db *sql.DB, query string, args ...any) sql.NullString {
	t.Helper()
	var v sql.NullString
	if err := db.QueryRow(query, args...).Scan(&v); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	return v
}

// A time written through the store in any zone keeps every session list
// readable, reads back as the same instant, and is stored as text whose SQL
// comparison agrees with instant order in every time column it reaches.
func FuzzSessionTimestampRoundTripAndOrder(f *testing.F) {
	// Benign seeds only: UTC, whole seconds.
	f.Add(int64(1782000000), int64(0), uint8(0), int16(0), int64(1_000_000_000), uint8(0), int16(0))
	f.Add(int64(1700000000), int64(0), uint8(0), int16(0), int64(60_000_000_000), uint8(0), int16(0))

	dir := f.TempDir()
	s := sqlitetest.MustOpenAt(f, dir)
	if err := s.UpsertProject(context.Background(), domain.ProjectRecord{
		ID: "tz", Path: "/tmp/tz", RegisteredAt: time.Now().UTC().Truncate(time.Second),
	}); err != nil {
		f.Fatal(err)
	}
	raw := openTimeProbeDB(f, dir, "sqlite", "?mode=ro")
	columns := timeColumns(f, raw, "sessions")
	ctx := context.Background()

	f.Fuzz(func(t *testing.T, sec, nsec int64, z1 uint8, off1 int16, deltaNs int64, z2 uint8, off2 int16) {
		t1, t2 := fuzzInstants(t, sec, nsec, z1, off1, deltaNs, z2, off2)
		write := func(at time.Time) domain.SessionID {
			rec := sampleRecord("tz")
			rec.CreatedAt, rec.UpdatedAt = at, at
			rec.FirstSignalAt = at
			rec.Activity.LastActivityAt = at
			rec.Metadata.NativeIdentityObservedAt = at
			rec.Metadata.LatestUserPromptAt = at
			rec.Metadata.LatestAssistantUpdateAt = at
			created, err := s.CreateSession(ctx, rec)
			if err != nil {
				t.Fatalf("create with %q: %v", at.String(), err)
			}
			return created.ID
		}
		a, b := write(t1), write(t2)

		// SQL order agrees with instant order in every session time column the
		// two writes set. A column the create left NULL or gave both rows the same
		// value is skipped; one it stamps itself is written earlier for a, too.
		compared := 0
		for _, c := range columns {
			ta := storedText(t, raw, fmt.Sprintf(`SELECT CAST(%q AS TEXT) FROM sessions WHERE id = ?`, c.column), a)
			tb := storedText(t, raw, fmt.Sprintf(`SELECT CAST(%q AS TEXT) FROM sessions WHERE id = ?`, c.column), b)
			if !ta.Valid || !tb.Valid || ta.String == tb.String {
				continue
			}
			compared++
			var less bool
			q := fmt.Sprintf(`SELECT (SELECT %[1]q FROM sessions WHERE id = ?) < (SELECT %[1]q FROM sessions WHERE id = ?)`, c.column)
			if err := raw.QueryRow(q, a, b).Scan(&less); err != nil {
				t.Fatalf("compare %s: %v", c.column, err)
			}
			if !less {
				t.Fatalf("%s: earlier instant %s stored as %q does not sort before later instant %s stored as %q",
					c.column, t1.UTC().Format(time.RFC3339Nano), ta.String, t2.UTC().Format(time.RFC3339Nano), tb.String)
			}
		}
		if compared < 3 {
			t.Fatalf("compared %d session time columns, want at least created_at, updated_at and activity_last_at", compared)
		}

		// Listing every session (what daemon boot does) still scans.
		if _, err := s.ListAllSessions(ctx); err != nil {
			t.Fatalf("ListAllSessions after writing %q and %q: %v", t1.String(), t2.String(), err)
		}
		// Every time field reads back as the same instant.
		for id, want := range map[domain.SessionID]time.Time{a: t1, b: t2} {
			got, ok, err := s.GetSession(ctx, id)
			if err != nil || !ok {
				t.Fatalf("get %s after writing %q: ok=%v err=%v", id, want.String(), ok, err)
			}
			for name, v := range map[string]time.Time{
				"created_at":                  got.CreatedAt,
				"updated_at":                  got.UpdatedAt,
				"first_signal_at":             got.FirstSignalAt,
				"activity_last_at":            got.Activity.LastActivityAt,
				"native_identity_observed_at": got.Metadata.NativeIdentityObservedAt,
				"latest_user_prompt_at":       got.Metadata.LatestUserPromptAt,
				"latest_assistant_update_at":  got.Metadata.LatestAssistantUpdateAt,
			} {
				if !v.Equal(want) {
					t.Fatalf("%s round trip: wrote %s, read %s", name, want, v)
				}
			}
		}
	})
}

// Every TIMESTAMP, DATETIME and DATE column in the schema, including ones added
// later, keeps both guarantees the store depends on:
//
//   - a time normalized to UTC (what every store write binds) is stored as text
//     that sorts in instant order and reads back as the same instant;
//   - a time in any other zone, as written before the store normalized times or
//     by a writer that bypasses it, still reads back as the same instant.
//
// The probe runs on a private migrated copy with triggers dropped and foreign
// key and CHECK enforcement off, so it can hold one row in every table.
func FuzzEveryTimestampColumnRoundTripAndOrder(f *testing.F) {
	f.Add(int64(1782000000), int64(0), uint8(0), int16(0), int64(1_000_000_000), uint8(0), int16(0))

	dir := f.TempDir()
	clone, err := sqlitetest.Open(dir)
	if err != nil {
		f.Fatal(err)
	}
	if err := clone.Close(); err != nil {
		f.Fatal(err)
	}
	// The store's driver binds times as given and reads every TIMESTAMP,
	// DATETIME and DATE column back as a time. One connection, so the
	// connection-level pragmas hold for every statement.
	db := openTimeProbeDB(f, dir, "ao-sqlite", "?_pragma=foreign_keys(0)&_pragma=synchronous(OFF)")
	columns := timeColumns(f, db, "")
	if len(columns) < 100 {
		f.Fatalf("found %d time columns, want the whole schema", len(columns))
	}
	seedProbeRows(f, db, columns)

	f.Fuzz(func(t *testing.T, sec, nsec int64, z1 uint8, off1 int16, deltaNs int64, z2 uint8, off2 int16) {
		t1, t2 := fuzzInstants(t, sec, nsec, z1, off1, deltaNs, z2, off2)
		// One transaction per input, rolled back, keeps the run fast and the
		// probe rows unchanged.
		tx, err := db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback() }()
		// write stores v in c, reads it back as a time and returns the stored text.
		write := func(c timeColumn, v, want time.Time) string {
			if _, err := tx.Exec(fmt.Sprintf(`UPDATE %q SET %q = ?`, c.table, c.column), v); err != nil {
				t.Fatalf("%s.%s: write %q: %v", c.table, c.column, v.String(), err)
			}
			var got time.Time
			var stored, kind string
			if err := tx.QueryRow(fmt.Sprintf(`SELECT %[2]q, CAST(%[2]q AS TEXT), typeof(%[2]q) FROM %[1]q`, c.table, c.column)).Scan(&got, &stored, &kind); err != nil {
				t.Fatalf("%s.%s: reading back %q: %v", c.table, c.column, v.String(), err)
			}
			if kind != "text" {
				t.Fatalf("%s.%s: %q was stored as %s, not text", c.table, c.column, stored, kind)
			}
			if !got.Equal(want) {
				t.Fatalf("%s.%s: stored %q, read %s, want %s", c.table, c.column, stored, got, want)
			}
			return stored
		}
		for _, c := range columns {
			early, late := write(c, t1.UTC(), t1), write(c, t2.UTC(), t2)
			if early >= late {
				t.Fatalf("%s.%s: earlier instant stored as %q does not sort before later instant stored as %q", c.table, c.column, early, late)
			}
			write(c, t1, t1)
		}
	})
}

// seedProbeRows drops the copy's triggers and leaves exactly one row in every
// table with a time column, filling each NOT NULL column without a default by
// its declared type.
func seedProbeRows(t testing.TB, conn *sql.DB, columns []timeColumn) {
	t.Helper()
	if _, err := conn.Exec(`PRAGMA ignore_check_constraints = ON`); err != nil {
		t.Fatal(err)
	}
	tx, err := conn.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback() }()
	triggers := queryStrings(t, tx, `SELECT name FROM sqlite_master WHERE type = 'trigger'`)
	for _, name := range triggers {
		if _, err := tx.Exec(fmt.Sprintf(`DROP TRIGGER %q`, name)); err != nil {
			t.Fatal(err)
		}
	}
	tables := map[string]bool{}
	for _, c := range columns {
		tables[c.table] = true
	}
	names := make([]string, 0, len(tables))
	for name := range tables {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, table := range names {
		cols, args := probeRowValues(t, tx, table)
		// Migrations seed some tables (singletons, defaults); keep exactly one row.
		if _, err := tx.Exec(fmt.Sprintf(`DELETE FROM %q`, table)); err != nil {
			t.Fatalf("clear %s: %v", table, err)
		}
		q := fmt.Sprintf(`INSERT INTO %q DEFAULT VALUES`, table)
		if len(cols) > 0 {
			q = fmt.Sprintf(`INSERT INTO %q (%s) VALUES (%s)`, table, strings.Join(cols, ", "), strings.TrimSuffix(strings.Repeat("?, ", len(cols)), ", "))
		}
		if _, err := tx.Exec(q, args...); err != nil {
			t.Fatalf("seed a probe row in %s: %v", table, err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

// probeRowValues returns the columns of table a probe row has to fill (NOT NULL
// without a default, or part of the primary key) with a value for each that
// fits its declared type.
func probeRowValues(t testing.TB, tx *sql.Tx, table string) ([]string, []any) {
	t.Helper()
	rows, err := tx.Query(`SELECT name, upper(type), "notnull", dflt_value IS NOT NULL, pk FROM pragma_table_xinfo(?) WHERE hidden = 0`, table)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	epoch := time.Unix(0, 0).UTC()
	var cols []string
	var args []any
	for rows.Next() {
		var name, typ string
		var notNull, hasDefault bool
		var pk int
		if err := rows.Scan(&name, &typ, &notNull, &hasDefault, &pk); err != nil {
			t.Fatal(err)
		}
		if (!notNull || hasDefault) && pk == 0 {
			continue
		}
		cols = append(cols, fmt.Sprintf("%q", name))
		switch {
		case typ == "TIMESTAMP" || typ == "DATETIME" || typ == "DATE":
			args = append(args, epoch)
		case strings.Contains(typ, "INT"):
			args = append(args, 1)
		case strings.Contains(typ, "CHAR"), strings.Contains(typ, "CLOB"), strings.Contains(typ, "TEXT"), typ == "":
			args = append(args, "probe")
		case strings.Contains(typ, "BLOB"):
			args = append(args, []byte("probe"))
		case strings.Contains(typ, "REAL"), strings.Contains(typ, "FLOAT"), strings.Contains(typ, "DOUBLE"):
			args = append(args, 1.0)
		default:
			args = append(args, 0)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return cols, args
}

func queryStrings(t testing.TB, tx *sql.Tx, query string) []string {
	t.Helper()
	rows, err := tx.Query(query)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}
