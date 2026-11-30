package sqlite

import (
	"database/sql"
	"fmt"
	"io/fs"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/pressly/goose/v3"
)

// From any migration history a user's database can reach, migrate() succeeds,
// records every migration this build ships, and ends at a fresh database's
// schema. A history is:
//
//   - an in-order prefix: an older build, or an upgrade interrupted anywhere,
//     because goose commits each migration on its own;
//   - optionally one later migration applied early, as a branch or nightly
//     build a few migrations ahead does, when it neither fails on the prefix
//     nor names anything the migrations it skipped create;
//   - optionally a version id a never-merged branch recorded in a gap.
//
// Fixed here: 2aa92b9955 (#3092, out-of-order history refused at startup) and
// the interrupted Chat upgrade (1..67). The same class: 1e936e9596,
// 5c94d6af57, 3d782c2bdb, cc9ba9bebb and the repairRenumbered* functions.
//
// Inputs name versions, not positions, so a seed keeps its meaning as
// migrations are added. Plain go test replays recent histories;
// AO_MIGRATION_HISTORY_SWEEP=n adds the old regression histories and n random
// ones.
func FuzzMigrateFromAnyReachableHistory(f *testing.F) {
	// Plain go test replays recent histories: each runs only the migrations
	// after its prefix, which keeps the package's -race job fast. The known
	// break stays visible as a skipped input.
	f.Add(int64(115), uint8(5), false, uint16(0)) // known break: 1..115, then 0121 early
	r := rand.New(rand.NewSource(97))
	versions := shippedMigrationVersions(f)
	for i := 0; i < 10; i++ {
		f.Add(versions[len(versions)-1-r.Intn(24)], uint8(r.Intn(migrationHistoryWindow+1)), r.Intn(2) == 0, uint16(r.Intn(1<<16)))
	}
	if n, _ := strconv.Atoi(os.Getenv("AO_MIGRATION_HISTORY_SWEEP")); n > 0 {
		// Old histories replay ~200 migrations each, about a minute under -race.
		f.Add(int64(0), uint8(0), false, uint16(0))  // empty database
		f.Add(int64(67), uint8(0), false, uint16(0)) // upgrade interrupted inside the Chat migrations
		f.Add(int64(12), uint8(4), false, uint16(0)) // 1..12, then 0017 early (#3092)
		f.Add(int64(21), uint8(0), true, uint16(0))  // a branch's 0022 recorded in main's gap
		f.Add(int64(98), uint8(2), false, uint16(0)) // 1..98, then 0101 early
		for i := 0; i < n; i++ {
			f.Add(versions[r.Intn(len(versions))], uint8(r.Intn(migrationHistoryWindow+1)), r.Intn(2) == 0, uint16(r.Intn(1<<16)))
		}
	}
	// The reference schema is the head snapshot after migrate()'s startup
	// steps, which is what a fresh database gets, without a second full run.
	var reference struct {
		sync.Once
		full, shapes []string
	}

	f.Fuzz(func(t *testing.T, prefixVersion int64, early uint8, foreign bool, gapPick uint16) {
		migrations := shippedMigrationList(t)
		reference.Do(func() {
			head := openMigratedDatabaseCopy(t, migrations[len(migrations)-1].Version)
			if err := migrate(head); err != nil {
				t.Fatalf("migrate the head snapshot: %v", err)
			}
			reference.full, reference.shapes = fullSchema(t, head), tableShapes(t, head)
		})
		if reference.full == nil {
			t.Fatal("no reference schema")
		}
		k := sort.Search(len(migrations), func(i int) bool { return migrations[i].Version > prefixVersion })
		var db *sql.DB
		history := []string{}
		if k == 0 {
			db = openEmptyDatabase(t)
		} else {
			db = openMigratedDatabaseCopy(t, migrations[k-1].Version)
			history = append(history, fmt.Sprintf("1..%d in order", migrations[k-1].Version))
		}
		earlyApplied := false
		if e := int(early) % (migrationHistoryWindow + 1); e > 0 && k+e < len(migrations) {
			j := k + e // skips migrations[k:j]
			if name, ok := referencesSkippedObject(t, migrations[j], migrations[k:j]); ok {
				t.Skipf("unreachable: %s uses %s, which a skipped migration creates", filepath.Base(migrations[j].Source), name)
			}
			if reason, ok := knownHistoryBreaks[filepath.Base(migrations[j].Source)]; ok && prefixVersion < reason.before {
				t.Skip(reason.why)
			}
			if err := applyOne(migrations[j], db); err != nil {
				t.Skipf("unreachable: %s does not apply onto %v: %v", filepath.Base(migrations[j].Source), history, err)
			}
			earlyApplied = true
			history = append(history, "then "+filepath.Base(migrations[j].Source)+" early")
		}
		if foreign && k > 0 && k < len(migrations) && migrations[k].Version-migrations[k-1].Version > 1 {
			gap := migrations[k].Version - migrations[k-1].Version - 1
			id := migrations[k-1].Version + 1 + int64(gapPick)%gap
			if _, err := db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)`, id); err != nil {
				t.Fatal(err)
			}
			history = append(history, fmt.Sprintf("foreign %d recorded", id))
		}

		if err := migrate(db); err != nil {
			t.Fatalf("history %v: migrate: %v", history, err)
		}
		applied := map[int64]bool{}
		for _, v := range queryVersions(t, db) {
			applied[v] = true
		}
		for _, m := range migrations {
			if !applied[m.Version] {
				t.Fatalf("history %v: %s never applied", history, filepath.Base(m.Source))
			}
		}
		// An early migration legitimately appends its columns before the skipped
		// ones', so only then are table columns compared as a set.
		got, want := fullSchema(t, db), reference.full
		if earlyApplied {
			got, want = tableShapes(t, db), reference.shapes
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("history %v: schema differs from a fresh database:\n%s", history, schemaDiff(got, want))
		}
	})
}

// migrationHistoryWindow bounds how far ahead of the main it forked from a
// branch build's migration can be.
const migrationHistoryWindow = 6

// knownHistoryBreaks are reachable histories main does not migrate yet, keyed
// by the migration applied early, for prefixes before the named version.
var knownHistoryBreaks = map[string]struct {
	before int64
	why    string
}{
	"0121_session_reviewer_agent_config.sql": {before: 118, why: "prepareSessionReviewerAgentConfigMigration records 0118 whenever " +
		"sessions.reviewer_agent_config exists, but that column now comes from 0121 and 0118 is the cancelled-turns rebuild, " +
		"so 0118 never runs: conversation_turns keeps rejecting 'cancelled' and a UNIQUE retry-source index. Fixed by #9423."},
}

func shippedMigrationList(t testing.TB) goose.Migrations {
	t.Helper()
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		t.Fatal(err)
	}
	migrations, err := goose.CollectMigrations("migrations", 0, goose.MaxVersion)
	if err != nil {
		t.Fatal(err)
	}
	return migrations
}

func shippedMigrationVersions(t testing.TB) []int64 {
	t.Helper()
	var out []int64
	for _, m := range shippedMigrationList(t) {
		out = append(out, m.Version)
	}
	return out
}

func applyOne(m *goose.Migration, db *sql.DB) error {
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	return m.Up(db)
}

var createdObject = regexp.MustCompile(`(?i)(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?|ADD\s+COLUMN\s+)["` + "`" + `]?(\w+)`)

// referencesSkippedObject reports a name that a skipped migration creates and
// m's SQL uses: m was then written after them, so no build applied it first.
func referencesSkippedObject(t testing.TB, m *goose.Migration, skipped []*goose.Migration) (string, bool) {
	t.Helper()
	text, err := fs.ReadFile(migrationsFS, m.Source)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range skipped {
		created, err := fs.ReadFile(migrationsFS, s.Source)
		if err != nil {
			t.Fatal(err)
		}
		for _, match := range createdObject.FindAllStringSubmatch(string(created), -1) {
			if regexp.MustCompile(`\b` + regexp.QuoteMeta(match[1]) + `\b`).Match(text) {
				return match[1], true
			}
		}
	}
	return "", false
}

func queryVersions(t testing.TB, db *sql.DB) []int64 {
	t.Helper()
	rows, err := db.Query(`SELECT version_id FROM goose_db_version WHERE is_applied = 1`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []int64
	for rows.Next() {
		var v int64
		if err := rows.Scan(&v); err != nil {
			t.Fatal(err)
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

// tableShapes is fullSchema with each table's columns as a sorted set.
func tableShapes(t testing.TB, db *sql.DB) []string {
	t.Helper()
	var out []string
	for _, object := range fullSchema(t, db) {
		kind, rest, _ := strings.Cut(object, " ")
		if kind != "table" {
			out = append(out, object)
			continue
		}
		name, _, _ := strings.Cut(rest, " ")
		out = append(out, "table "+name+" "+strings.Join(sortedColumns(t, db, name), ", "))
	}
	return out
}

func sortedColumns(t testing.TB, db *sql.DB, table string) []string {
	t.Helper()
	rows, err := db.Query(`SELECT name || ':' || type || ':' || "notnull" || ':' || COALESCE(dflt_value, '') || ':' || pk FROM pragma_table_info(?)`, table)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var c string
		if err := rows.Scan(&c); err != nil {
			t.Fatal(err)
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	sort.Strings(out)
	return out
}

func schemaDiff(got, want []string) string {
	in := func(list []string) map[string]bool {
		m := map[string]bool{}
		for _, s := range list {
			m[s] = true
		}
		return m
	}
	g, w := in(got), in(want)
	var lines []string
	for _, s := range got {
		if !w[s] {
			lines = append(lines, "+ "+s)
		}
	}
	for _, s := range want {
		if !g[s] {
			lines = append(lines, "- "+s)
		}
	}
	return strings.Join(lines, "\n")
}
