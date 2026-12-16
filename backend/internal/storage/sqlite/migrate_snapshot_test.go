package sqlite

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"go/ast"
	"go/build/constraint"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"github.com/pressly/goose/v3"
)

// migrationSnapshots caches a database image for every goose version the
// package's tests start from. Under -race a single full migration replay costs
// ~12s, and the suite has ~80 tests that each rebuilt their starting schema
// from scratch, so the package spent ~15 minutes replaying migrations. Images
// are built once, in ascending order, one migration at a time: the package now
// pays for one replay no matter how many versions the tests ask for.
var migrationSnapshots struct {
	sync.Mutex
	images  map[int64][]byte
	highest int64
}

// snapshotDSN keeps the checkpoint databases in rollback-journal mode so ao.db
// is complete on disk after every commit. WAL would leave committed frames in a
// sidecar file that a plain file read silently misses.
const snapshotDSN = "?_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)"

// noForeignKeysDSN is for tests that seed rows whose parents do not exist yet.
const noForeignKeysDSN = "?_pragma=busy_timeout(5000)"

var embeddedMigrationVersions struct {
	sync.Once
	versions []int64
	hash     string
	err      error
}

// resolveEmbeddedMigrationVersion returns the highest real migration version in
// migrationsFS at or below version and a SHA-256 digest of all embedded
// migration files so reused disk caches never serve stale schemas.
func resolveEmbeddedMigrationVersion(t *testing.T, version int64) (int64, string) {
	t.Helper()
	embeddedMigrationVersions.Do(func() {
		entries, err := fs.ReadDir(migrationsFS, "migrations")
		if err != nil {
			embeddedMigrationVersions.err = err
			return
		}
		h := sha256.New()
		versions := make([]int64, 0, len(entries))
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
				continue
			}
			v, err := goose.NumericComponent(entry.Name())
			if err != nil {
				embeddedMigrationVersions.err = err
				return
			}
			data, err := fs.ReadFile(migrationsFS, "migrations/"+entry.Name())
			if err != nil {
				embeddedMigrationVersions.err = err
				return
			}
			_, _ = h.Write([]byte(entry.Name()))
			_, _ = h.Write([]byte{0})
			_, _ = h.Write(data)
			_, _ = h.Write([]byte{0})
			versions = append(versions, v)
		}
		slices.Sort(versions)
		embeddedMigrationVersions.versions = versions
		embeddedMigrationVersions.hash = hex.EncodeToString(h.Sum(nil))[:16]
	})
	if embeddedMigrationVersions.err != nil {
		t.Fatalf("list embedded migrations: %v", embeddedMigrationVersions.err)
	}
	var target int64
	for _, v := range embeddedMigrationVersions.versions {
		if v <= version {
			target = v
		}
	}
	if target == 0 {
		t.Fatalf("no embedded migrations at or below version %d", version)
	}
	return target, embeddedMigrationVersions.hash
}

// migratedDatabaseSnapshot returns a copy of a database migrated through
// version. Versions below the highest one built are served from the cache, so
// requests may arrive in any order. When AO_TEST_SQLITE_CACHE_DIR is set (e.g.
// by CI pre-warming), snapshots are keyed by the SHA-256 of embedded migrations
// so reused cache directories never serve stale schemas.
func migratedDatabaseSnapshot(t *testing.T, version int64) []byte {
	t.Helper()
	migrationSnapshots.Lock()
	defer migrationSnapshots.Unlock()
	if snapshot, ok := migrationSnapshots.images[version]; ok {
		return append([]byte(nil), snapshot...)
	}
	if cacheDir := os.Getenv("AO_TEST_SQLITE_CACHE_DIR"); cacheDir != "" {
		target, hash := resolveEmbeddedMigrationVersion(t, version)
		if snapshot, ok := loadCachedMigrationSnapshot(cacheDir, hash, target); ok {
			if migrationSnapshots.images == nil {
				migrationSnapshots.images = map[int64][]byte{}
			}
			migrationSnapshots.images[target] = snapshot
			migrationSnapshots.images[version] = snapshot
			return append([]byte(nil), snapshot...)
		}
	}
	snapshot := buildMigrationSnapshots(t, version, migrationsFS)
	if cacheDir := os.Getenv("AO_TEST_SQLITE_CACHE_DIR"); cacheDir != "" {
		_, hash := resolveEmbeddedMigrationVersion(t, version)
		saveCachedMigrationSnapshots(t, cacheDir, hash, migrationSnapshots.images)
	}
	return append([]byte(nil), snapshot...)
}

func loadCachedMigrationSnapshot(cacheDir, migrationsHash string, targetVersion int64) ([]byte, bool) {
	snapPath := filepath.Join(filepath.Clean(cacheDir), "snapshots-"+migrationsHash, fmt.Sprintf("%d.db", targetVersion))
	data, err := os.ReadFile(snapPath)
	if err != nil {
		return nil, false
	}
	return data, true
}

func saveCachedMigrationSnapshots(t *testing.T, cacheDir, migrationsHash string, images map[int64][]byte) {
	t.Helper()
	snapDir := filepath.Join(filepath.Clean(cacheDir), "snapshots-"+migrationsHash)
	if err := os.MkdirAll(snapDir, 0o750); err != nil {
		t.Fatalf("create snapshot cache dir: %v", err)
	}
	for v, data := range images {
		dst := filepath.Join(snapDir, fmt.Sprintf("%d.db", v))
		if _, err := os.Stat(dst); err == nil {
			continue
		}
		writeFileAtomic(t, dst, data)
	}
}

func writeFileAtomic(t *testing.T, dst string, data []byte) {
	t.Helper()
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".tmp-*")
	if err != nil {
		t.Fatalf("create temp cache file: %v", err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		t.Fatalf("write temp cache file: %v", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		t.Fatalf("close temp cache file: %v", err)
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		_ = os.Remove(tmpPath)
		t.Fatalf("rename temp cache file: %v", err)
	}
}

func buildMigrationSnapshots(t *testing.T, version int64, fsys fs.FS) []byte {
	t.Helper()
	subFS, err := fs.Sub(fsys, "migrations")
	if err != nil {
		t.Fatalf("sub migrations fs: %v", err)
	}
	if migrationSnapshots.images == nil {
		migrationSnapshots.images = map[int64][]byte{}
	}
	databasePath := filepath.Join(t.TempDir(), "ao.db")
	if migrationSnapshots.highest > 0 {
		if err := os.WriteFile(databasePath, migrationSnapshots.images[migrationSnapshots.highest], 0o600); err != nil {
			t.Fatalf("resume migration checkpoint %d: %v", migrationSnapshots.highest, err)
		}
	}
	db, err := sql.Open("sqlite", "file:"+databasePath+snapshotDSN)
	if err != nil {
		t.Fatalf("open migration checkpoint: %v", err)
	}
	defer func() { _ = db.Close() }()
	provider, err := goose.NewProvider(goose.DialectSQLite3, db, subFS, goose.WithLogger(goose.NopLogger()))
	if err != nil {
		t.Fatalf("create goose provider: %v", err)
	}
	var target int64
	for _, src := range provider.ListSources() {
		if src.Version <= version {
			target = src.Version
		}
	}
	if target == 0 {
		t.Fatalf("no migrations found at or below version %d", version)
	}
	// Missing IDs mean the preceding schema, including existing callers that
	// request latest-1 when the latest migration has a timestamp ID.
	if snapshot, ok := migrationSnapshots.images[target]; ok {
		migrationSnapshots.images[version] = snapshot
		return snapshot
	}
	ctx := context.Background()
	for migrationSnapshots.highest < target {
		res, err := provider.UpByOne(ctx)
		if errors.Is(err, goose.ErrNoNextVersion) {
			break
		}
		if err != nil {
			t.Fatalf("migrate step after %d: %v", migrationSnapshots.highest, err)
		}
		next := res.Source.Version
		snapshot, err := os.ReadFile(databasePath)
		if err != nil {
			t.Fatalf("read migration checkpoint %d: %v", next, err)
		}
		migrationSnapshots.images[next] = snapshot
		migrationSnapshots.highest = next
	}
	migrationSnapshots.images[version] = migrationSnapshots.images[migrationSnapshots.highest]
	return migrationSnapshots.images[version]
}

// openMigratedDatabaseCopy returns an isolated database migrated through
// version, opened with the package's production pragmas. Tests that exercise
// migration behaviour seed their legacy data here and then call migrate().
func openMigratedDatabaseCopy(t *testing.T, version int64) *sql.DB {
	t.Helper()
	return openMigratedDatabaseCopyAt(t, t.TempDir(), version, pragmas)
}

// openMigratedDatabaseCopyNoForeignKeys is for tests that seed rows whose
// parents do not exist yet.
func openMigratedDatabaseCopyNoForeignKeys(t *testing.T, version int64) *sql.DB {
	t.Helper()
	return openMigratedDatabaseCopyAt(t, t.TempDir(), version, noForeignKeysDSN)
}

// openMigratedDatabaseCopyAt clones the snapshot for version into dataDir. Use
// it when the test later hands that directory to the production Open path.
func openMigratedDatabaseCopyAt(t *testing.T, dataDir string, version int64, dsn string) *sql.DB {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dataDir, "ao.db"), migratedDatabaseSnapshot(t, version), 0o600); err != nil {
		t.Fatalf("copy migration %d checkpoint: %v", version, err)
	}
	db, err := sql.Open("sqlite", databaseURI(dataDir)+dsn)
	if err != nil {
		t.Fatalf("open migration %d copy: %v", version, err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

// upTo migrates the db to a specific goose version, sharing migrate()'s goose
// global setup under gooseMu.
func upTo(t *testing.T, db *sql.DB, version int64) {
	t.Helper()
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		t.Fatalf("set dialect: %v", err)
	}
	if err := goose.UpTo(db, "migrations", version); err != nil {
		t.Fatalf("migrate to %d: %v", version, err)
	}
}

func downTo(t *testing.T, db *sql.DB, version int64) {
	t.Helper()
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		t.Fatalf("set dialect: %v", err)
	}
	if err := goose.DownTo(db, "migrations", version); err != nil {
		t.Fatalf("down to %d: %v", version, err)
	}
}

// TestNonRaceSQLiteTestsAreSingleThreaded guards the //go:build !race split
// used for historical SQL migration tests: only strictly single-threaded tests
// (no goroutines, no t.Parallel, no sync imports) may opt out of -race, since
// CI runs them in a dedicated non-race step beside storage-race.
func TestNonRaceSQLiteTestsAreSingleThreaded(t *testing.T) {
	matches, err := filepath.Glob("*_test.go")
	if err != nil {
		t.Fatalf("glob test files: %v", err)
	}
	fset := token.NewFileSet()
	checked := 0
	for _, path := range matches {
		src, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		if !fileExcludesRaceBuildTag(src) {
			continue
		}
		checked++
		file, err := parser.ParseFile(fset, path, src, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		for _, imp := range file.Imports {
			if imp.Path != nil && strings.Trim(imp.Path.Value, `"`) == "sync" {
				t.Errorf("%s: //go:build !race test file must not import sync", path)
			}
		}
		ast.Inspect(file, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.GoStmt:
				t.Errorf("%s:%d: //go:build !race test file must not spawn goroutines", path, fset.Position(node.Pos()).Line)
			case *ast.CallExpr:
				if sel, ok := node.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Parallel" {
					t.Errorf("%s:%d: //go:build !race test file must not call Parallel()", path, fset.Position(node.Pos()).Line)
				}
			}
			return true
		})
	}
	if checked == 0 {
		t.Fatal("expected at least one //go:build !race test file in storage/sqlite")
	}
}

func fileExcludesRaceBuildTag(src []byte) bool {
	for _, line := range strings.Split(string(src), "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "package ") {
			return false
		}
		if !constraint.IsGoBuild(trimmed) {
			continue
		}
		expr, err := constraint.Parse(trimmed)
		if err != nil {
			continue
		}
		if expr.Eval(func(string) bool { return false }) && !expr.Eval(func(tag string) bool { return tag == "race" }) {
			return true
		}
	}
	return false
}

func TestMigrationSnapshotsWithSparseTimestampVersions(t *testing.T) {
	migrationSnapshots.Lock()
	defer migrationSnapshots.Unlock()
	images, highest := migrationSnapshots.images, migrationSnapshots.highest
	defer func() {
		migrationSnapshots.images, migrationSnapshots.highest = images, highest
	}()
	migrationSnapshots.images, migrationSnapshots.highest = nil, 0

	const firstTimestamp, lastTimestamp = int64(20261013093000123), int64(20261014093000123)
	fsys := fstest.MapFS{
		"migrations/0001_initial.sql": {Data: []byte(`-- +goose Up
CREATE TABLE checkpoints (version INTEGER PRIMARY KEY);
INSERT INTO checkpoints VALUES (1);
`)},
		"migrations/0003_legacy.sql": {Data: []byte(`-- +goose Up
INSERT INTO checkpoints VALUES (3);
`)},
		"migrations/20261013093000123_first.sql": {Data: []byte(`-- +goose Up
INSERT INTO checkpoints VALUES (20261013093000123);
`)},
		"migrations/20261014093000123_last.sql": {Data: []byte(`-- +goose Up
INSERT INTO checkpoints VALUES (20261014093000123);
`)},
	}
	for _, tt := range []struct {
		requested int64
		applied   int64
		rows      int
	}{
		{3, 3, 2},
		{22, 3, 2},
		{firstTimestamp, firstTimestamp, 3},
		{lastTimestamp, lastTimestamp, 4},
		{firstTimestamp - 1, 3, 2},
		{2, 1, 1},
		{firstTimestamp + 1, firstTimestamp, 3},
		{lastTimestamp - 1, firstTimestamp, 3},
		{lastTimestamp, lastTimestamp, 4},
	} {
		snapshot := buildMigrationSnapshots(t, tt.requested, fsys)
		databasePath := filepath.Join(t.TempDir(), "ao.db")
		if err := os.WriteFile(databasePath, snapshot, 0o600); err != nil {
			t.Fatalf("copy checkpoint %d: %v", tt.requested, err)
		}
		db, err := sql.Open("sqlite", "file:"+databasePath+snapshotDSN)
		if err != nil {
			t.Fatalf("open checkpoint %d: %v", tt.requested, err)
		}
		var applied int64
		var rows int
		err = db.QueryRow(`SELECT
			(SELECT MAX(version_id) FROM goose_db_version WHERE is_applied = 1),
			(SELECT COUNT(*) FROM checkpoints)`).Scan(&applied, &rows)
		_ = db.Close()
		if err != nil {
			t.Fatalf("read checkpoint %d: %v", tt.requested, err)
		}
		if applied != tt.applied || rows != tt.rows {
			t.Fatalf("checkpoint %d: applied/rows = %d/%d, want %d/%d", tt.requested, applied, rows, tt.applied, tt.rows)
		}
	}
}

// TestMigrationSnapshotsMatchTheRequestedVersion guards the cache: a snapshot
// must record exactly the requested version, must be independent of the images
// it was built from, and must carry the schema that version really has.
func TestMigrationSnapshotsMatchTheRequestedVersion(t *testing.T) {
	latest, err := expectedMigrationVersion()
	if err != nil {
		t.Fatalf("expected migration version: %v", err)
	}

	// Deliberately request a high version first so the lower ones are served
	// from the cache rather than rebuilt.
	for _, version := range []int64{latest, 12, 43, 103, latest} {
		db := openMigratedDatabaseCopy(t, version)
		var got int64
		if err := db.QueryRow(
			`SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied = 1`,
		).Scan(&got); err != nil {
			t.Fatalf("read applied version at %d: %v", version, err)
		}
		if got != version {
			t.Fatalf("snapshot %d reports applied version %d", version, got)
		}
	}

	// A clone must not share schema, data, or ledger state with the snapshot it
	// came from or with a sibling clone.
	first := openMigratedDatabaseCopy(t, 103)
	if _, err := first.Exec(`
INSERT INTO projects (id, path, registered_at) VALUES ('clone-only', '/clone-only', CURRENT_TIMESTAMP);
CREATE TABLE clone_only (id INTEGER);
INSERT INTO goose_db_version (version_id, is_applied) VALUES (9999, 1);
`); err != nil {
		t.Fatalf("seed clone: %v", err)
	}
	second := openMigratedDatabaseCopy(t, 103)
	var leakedRows, leakedTables, leakedVersions int
	if err := second.QueryRow(`SELECT
		(SELECT COUNT(*) FROM projects WHERE id = 'clone-only'),
		(SELECT COUNT(*) FROM sqlite_master WHERE name = 'clone_only'),
		(SELECT COUNT(*) FROM goose_db_version WHERE version_id = 9999)`).Scan(&leakedRows, &leakedTables, &leakedVersions); err != nil {
		t.Fatalf("read second clone: %v", err)
	}
	if leakedRows != 0 || leakedTables != 0 || leakedVersions != 0 {
		t.Fatalf("clone leaked rows/tables/versions = %d/%d/%d into a sibling clone", leakedRows, leakedTables, leakedVersions)
	}
}
