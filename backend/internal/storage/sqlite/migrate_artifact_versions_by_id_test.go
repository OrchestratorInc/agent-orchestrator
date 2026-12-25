//go:build !race

package sqlite

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
)

func artifactVersionsByIDMigration(t *testing.T) int64 {
	t.Helper()
	for version, name := range shippedMigrations {
		if strings.HasSuffix(name, "_artifact_versions_by_artifact_id.sql") {
			return version
		}
	}
	t.Fatal("migration not found")
	return 0
}

func queryLines(t *testing.T, db *sql.DB, query string) []string {
	t.Helper()
	rows, err := db.Query(query)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	columns, err := rows.Columns()
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for rows.Next() {
		values := make([]sql.NullString, len(columns))
		targets := make([]any, len(columns))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			t.Fatal(err)
		}
		out = append(out, fmt.Sprint(values))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

const (
	versionsByPath = `SELECT session_id, path, version, sha256, size, content_type, mtime, CAST(created_at AS TEXT), source, harness, restored_from
		FROM session_artifact_versions ORDER BY 1, 2, 3`
	versionsByArtifact = `SELECT a.session_id, a.path, v.version, v.sha256, v.size, v.content_type, v.mtime, CAST(v.created_at AS TEXT), v.source, v.harness, v.restored_from
		FROM session_artifact_versions AS v JOIN session_artifacts AS a ON a.id = v.artifact_id ORDER BY 1, 2, 3`
	allArtifacts = `SELECT id, session_id, path, CAST(registered_at AS TEXT), file_dev, file_ino, file_birth, file_generation, file_mtime, previous_paths, CAST(created_at AS TEXT)
		FROM session_artifacts ORDER BY 1`
	schemaOfVersions = `SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name LIKE 'session_artifact%' ORDER BY name`
)

func seedArtifactVersionsByPath(t *testing.T, db *sql.DB) {
	t.Helper()
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	for i, session := range []string{"web-1", "web-2"} {
		mustExec(t, db, `INSERT INTO sessions (id, project_id, kind, num, created_at, updated_at, activity_last_at)
			VALUES (?, 'web', 'worker', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, session, i+1)
	}
	mustExec(t, db, `INSERT INTO session_artifacts (id, session_id, path, registered_at, file_dev, file_ino, file_birth, previous_paths, created_at) VALUES
		('id-report', 'web-1', 'report.html', '2026-12-01 10:00:00+00:00', 1, 2, 3, '["draft.html"]', '2026-12-01 09:00:00+00:00'),
		('id-nofile', 'web-1', 'gone.html', '2026-12-01 10:00:00+00:00', 0, 0, 0, '[]', '2026-12-01 09:00:00+00:00'),
		('id-other', 'web-2', 'report.html', NULL, 1, 9, 9, '[]', '2026-12-01 09:00:00+00:00')`)
	version := func(session, path string, n int, sha, at, source string, restored int) {
		mustExec(t, db, `INSERT INTO session_artifact_versions (session_id, path, version, sha256, size, content_type, mtime, created_at, source, harness, restored_from)
			VALUES (?, ?, ?, ?, ?, 'text/html', ?, ?, ?, 'codex', ?)`, session, path, n, sha, n, n, at, source, restored)
	}
	for n := 11; n <= 60; n++ {
		version("web-1", "report.html", n, fmt.Sprintf("sha-%d", n%7), "2026-12-02 10:00:00+00:00", "agent", 0)
	}
	version("web-1", "report.html", 61, "sha-1", "2026-12-03 10:00:00+00:00", "user", 15)
	version("web-1", "untracked.md", 2, "sha-1", "2026-12-05 10:00:00+00:00", "user", 1)
	version("web-1", "untracked.md", 1, "sha-u", "2026-12-04 10:00:00+00:00", "agent", 0)
	version("web-2", "report.html", 1, "sha-1", "2026-12-02 10:00:00+00:00", "agent", 0)
}

func requireSoundDatabase(t *testing.T, db *sql.DB) {
	t.Helper()
	if problems := queryLines(t, db, `PRAGMA foreign_key_check`); len(problems) != 0 {
		t.Fatalf("foreign key problems: %v", problems)
	}
	var integrity string
	if err := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("integrity = %q, %v", integrity, err)
	}
}

func TestArtifactVersionsMoveToArtifactIDsAndBack(t *testing.T) {
	version := artifactVersionsByIDMigration(t)
	db := openMigratedDatabaseCopy(t, version-1)
	seedArtifactVersionsByPath(t, db)
	versions, artifacts := queryLines(t, db, versionsByPath), queryLines(t, db, allArtifacts)

	upTo(t, db, version)
	if got := queryLines(t, db, versionsByArtifact); !slices.Equal(got, versions) {
		t.Fatalf("versions after the move = %v, want %v", got, versions)
	}
	after := queryLines(t, db, allArtifacts)
	if len(after) != len(artifacts)+1 {
		t.Fatalf("artifacts after the move = %v", after)
	}
	for _, artifact := range artifacts {
		if !slices.Contains(after, artifact) {
			t.Fatalf("artifact %s changed: %v", artifact, after)
		}
	}
	var id, createdAt string
	if err := db.QueryRow(`SELECT id, CAST(created_at AS TEXT) FROM session_artifacts WHERE session_id = 'web-1' AND path = 'untracked.md'`).Scan(&id, &createdAt); err != nil {
		t.Fatal(err)
	}
	if len(id) != 36 || createdAt != "2026-12-04 10:00:00+00:00" {
		t.Fatalf("artifact made for versions without one = %q created %q", id, createdAt)
	}
	requireSoundDatabase(t, db)

	downTo(t, db, version-1)
	if got := queryLines(t, db, versionsByPath); !slices.Equal(got, versions) {
		t.Fatalf("versions after going back = %v, want %v", got, versions)
	}
	requireSoundDatabase(t, db)
}

func TestArtifactVersionsMoveRollsBackAndRetriesAfterAFailure(t *testing.T) {
	version := artifactVersionsByIDMigration(t)
	db := openMigratedDatabaseCopy(t, version-1)
	seedArtifactVersionsByPath(t, db)
	versions, artifacts, schema := queryLines(t, db, versionsByPath), queryLines(t, db, allArtifacts), queryLines(t, db, schemaOfVersions)
	// Taking the new index's name fails the last statement, after every row moved.
	mustExec(t, db, `CREATE TABLE idx_session_artifact_versions_sha_block (sha256 TEXT)`)
	mustExec(t, db, `DROP INDEX idx_session_artifact_versions_sha`)
	mustExec(t, db, `CREATE INDEX idx_session_artifact_versions_sha ON idx_session_artifact_versions_sha_block (sha256)`)

	gooseMu.Lock()
	err := goose.UpTo(db, "migrations", version)
	gooseMu.Unlock()
	if err == nil {
		t.Fatal("the move went through despite the taken index name")
	}
	if got := queryLines(t, db, versionsByPath); !slices.Equal(got, versions) {
		t.Fatalf("versions after a failed move = %v", got)
	}
	if got := queryLines(t, db, allArtifacts); !slices.Equal(got, artifacts) {
		t.Fatalf("artifacts after a failed move = %v", got)
	}

	mustExec(t, db, `DROP TABLE idx_session_artifact_versions_sha_block`)
	mustExec(t, db, `CREATE INDEX idx_session_artifact_versions_sha ON session_artifact_versions(session_id, sha256)`)
	if got := queryLines(t, db, schemaOfVersions); !slices.Equal(got, schema) {
		t.Fatalf("schema after a failed move = %v, want %v", got, schema)
	}
	upTo(t, db, version)
	if got := queryLines(t, db, versionsByArtifact); !slices.Equal(got, versions) {
		t.Fatalf("versions after the retry = %v", got)
	}
}

func openRawDatabase(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", databaseURI(filepath.Dir(path))+pragmas)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestOpenCopiesTheDatabaseBeforeArtifactVersionsMove(t *testing.T) {
	version := artifactVersionsByIDMigration(t)
	dataDir := t.TempDir()
	db := openMigratedDatabaseCopyAt(t, dataDir, version-1, pragmas)
	seedArtifactVersionsByPath(t, db)
	versions, artifacts := queryLines(t, db, versionsByPath), queryLines(t, db, allArtifacts)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	// What an interrupted copy left is replaced.
	target := databaseCopyPath(dataDir)
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, stale := range []string{target, target + ".partial", target + ".partial-journal"} {
		if err := os.WriteFile(stale, []byte("stale"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 { // the second start has nothing to move and makes no copy
		store, err := Open(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
	}
	entries, err := os.ReadDir(filepath.Dir(target))
	if err != nil || len(entries) != 1 {
		t.Fatalf("copies = %v, %v; want one", entries, err)
	}
	if info, err := os.Stat(target); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Fatalf("copy = %v, %v; want it private", info, err)
	}

	restored := t.TempDir()
	body, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(restored, "ao.db"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	old := openRawDatabase(t, filepath.Join(restored, "ao.db"))
	var applied int64
	if err := old.QueryRow(`SELECT MAX(version_id) FROM goose_db_version`).Scan(&applied); err != nil || applied >= version {
		t.Fatalf("the copy has migration %d applied, %v; an older build would refuse it", applied, err)
	}
	if !slices.Equal(queryLines(t, old, versionsByPath), versions) || !slices.Equal(queryLines(t, old, allArtifacts), artifacts) {
		t.Fatal("the copy differs from the database it was made from")
	}
	requireSoundDatabase(t, old)
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := Open(restored)
	if err != nil {
		t.Fatalf("update a restored copy: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if got := queryLines(t, openRawDatabase(t, filepath.Join(restored, "ao.db")), versionsByArtifact); !slices.Equal(got, versions) {
		t.Fatalf("versions after updating a restored copy = %v", got)
	}
}

func TestOpenChangesNothingWhenTheDatabaseCopyFails(t *testing.T) {
	version := artifactVersionsByIDMigration(t)
	dataDir := t.TempDir()
	// Several migrations are pending: none of them may run.
	db := openMigratedDatabaseCopyAt(t, dataDir, 20261220000000000, pragmas)
	seedArtifactVersionsByPath(t, db)
	before := append(queryLines(t, db, versionsByPath), queryLines(t, db, `SELECT version_id, is_applied FROM goose_db_version ORDER BY id`)...)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	blocker := filepath.Dir(databaseCopyPath(dataDir))
	if err := os.WriteFile(blocker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if store, err := Open(dataDir); err == nil {
		_ = store.Close()
		t.Fatal("the database was updated without a copy")
	} else if !strings.Contains(err.Error(), "nothing was changed") {
		t.Fatalf("err = %v", err)
	}
	db = openRawDatabase(t, filepath.Join(dataDir, "ao.db"))
	after := append(queryLines(t, db, versionsByPath), queryLines(t, db, `SELECT version_id, is_applied FROM goose_db_version ORDER BY id`)...)
	if !slices.Equal(after, before) {
		t.Fatal("a failed copy changed the database")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(blocker); err != nil {
		t.Fatal(err)
	}
	store, err := Open(dataDir)
	if err != nil {
		t.Fatalf("open once the copy can be made: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	var applied int64
	if err := openRawDatabase(t, filepath.Join(dataDir, "ao.db")).QueryRow(`SELECT MAX(version_id) FROM goose_db_version`).Scan(&applied); err != nil || applied < version {
		t.Fatalf("applied = %d, %v", applied, err)
	}
}

func TestOpenMakesNoCopyWithoutArtifactVersions(t *testing.T) {
	for name, version := range map[string]int64{"new database": 0, "before artifacts": 180, "no versions yet": artifactVersionsByIDMigration(t) - 1} {
		t.Run(name, func(t *testing.T) {
			dataDir := t.TempDir()
			if version != 0 {
				if err := openMigratedDatabaseCopyAt(t, dataDir, version, pragmas).Close(); err != nil {
					t.Fatal(err)
				}
			}
			store, err := Open(dataDir)
			if err != nil {
				t.Fatal(err)
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(filepath.Dir(databaseCopyPath(dataDir))); !os.IsNotExist(err) {
				t.Fatalf("a copy was made: %v", err)
			}
		})
	}
}

// Versions older than artifact rows get their artifacts from an earlier
// migration of the same update.
func TestOpenMovesVersionsOlderThanArtifactRows(t *testing.T) {
	dataDir := t.TempDir()
	db := openMigratedDatabaseCopyAt(t, dataDir, 200, pragmas)
	mustExec(t, db, `INSERT INTO projects (id, path, registered_at) VALUES ('web', '/tmp/web', CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO sessions (id, project_id, kind, num, created_at, updated_at, activity_last_at)
		VALUES ('web-1', 'web', 'worker', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
	mustExec(t, db, `INSERT INTO session_artifact_versions (session_id, path, version, sha256, size, content_type, mtime, created_at)
		VALUES ('web-1', 'a.html', 3, 'sha-a', 1, 'text/html', 1, '2026-10-01 10:00:00+00:00')`)
	versions := queryLines(t, db, versionsByPath)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	after := openRawDatabase(t, filepath.Join(dataDir, "ao.db"))
	if got := queryLines(t, after, versionsByArtifact); !slices.Equal(got, versions) {
		t.Fatalf("versions = %v, want %v", got, versions)
	}
	requireSoundDatabase(t, after)
	if _, err := os.Stat(databaseCopyPath(dataDir)); err != nil {
		t.Fatal(err)
	}
}
