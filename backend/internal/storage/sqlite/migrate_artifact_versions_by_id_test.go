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
	return migrationNamed(t, "_artifact_versions_by_artifact_id.sql")
}

func migrationNamed(t *testing.T, suffix string) int64 {
	t.Helper()
	for version, name := range shippedMigrations {
		if strings.HasSuffix(name, suffix) {
			return version
		}
	}
	t.Fatalf("migration %s not found", suffix)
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

const (
	artifactsWithoutSession = `SELECT id, folder, path, CAST(registered_at AS TEXT), previous_paths, CAST(created_at AS TEXT)
		FROM session_artifacts WHERE session_id IS NULL ORDER BY 1`
	keptArtifacts = `SELECT id, session_id, path, CAST(registered_at AS TEXT), previous_paths, CAST(created_at AS TEXT)
		FROM kept_artifacts WHERE session_id NOT IN (SELECT id FROM sessions) ORDER BY 1`
	keptArtifactSessions = `SELECT session_id, project_id, title, CAST(kept_at AS TEXT) FROM kept_artifact_sessions ORDER BY 1`
)

func seedKeptArtifacts(t *testing.T, db *sql.DB) {
	t.Helper()
	mustExec(t, db, `INSERT INTO kept_artifact_sessions (session_id, project_id, title, kept_at) VALUES
		('web-0', 'web', 'Old report', '2026-12-06 10:00:00+00:00'), ('web-2', 'web', 'Delete failed', '2026-12-06 10:00:00+00:00')`)
	mustExec(t, db, `INSERT INTO kept_artifacts (id, session_id, path, registered_at, previous_paths, created_at) VALUES
		('id-kept', 'web-0', 'kept.md', '2026-12-01 10:00:00+00:00', '["old.md"]', '2026-12-01 09:00:00+00:00'),
		('id-other', 'web-2', 'report.html', NULL, '[]', '2026-12-01 09:00:00+00:00')`)
}

func TestArtifactsMoveOutOfTheirSessionsAndBack(t *testing.T) {
	version := migrationNamed(t, "_artifacts_without_session.sql")
	db := openMigratedDatabaseCopy(t, artifactVersionsByIDMigration(t)-1)
	seedArtifactVersionsByPath(t, db)
	upTo(t, db, version-1)
	seedKeptArtifacts(t, db)
	versions, artifacts := queryLines(t, db, versionsByArtifact), queryLines(t, db, allArtifacts)
	kept, folders := queryLines(t, db, keptArtifacts), queryLines(t, db, keptArtifactSessions)
	if len(kept) != 1 {
		t.Fatalf("seeded kept rows = %v", kept)
	}

	// Taking an index's name fails one of the last statements, after every row moved.
	mustExec(t, db, `CREATE TABLE blocker (x TEXT)`)
	mustExec(t, db, `CREATE INDEX idx_session_artifacts_session ON blocker (x)`)
	gooseMu.Lock()
	err := goose.UpTo(db, "migrations", version)
	gooseMu.Unlock()
	if err == nil {
		t.Fatal("the update went through despite the taken index name")
	}
	same := func(when string) {
		t.Helper()
		if !slices.Equal(queryLines(t, db, versionsByArtifact), versions) || !slices.Equal(queryLines(t, db, allArtifacts), artifacts) ||
			!slices.Equal(queryLines(t, db, keptArtifacts), kept) || !slices.Equal(queryLines(t, db, keptArtifactSessions), folders) {
			t.Fatalf("%s: the artifacts differ from before the update", when)
		}
		requireSoundDatabase(t, db)
	}
	same("after a failed update")
	mustExec(t, db, `DROP TABLE blocker`)

	upTo(t, db, version)
	if got := queryLines(t, db, versionsByArtifact); !slices.Equal(got, versions) {
		t.Fatalf("versions = %v, want %v", got, versions)
	}
	if got := queryLines(t, db, artifactsWithoutSession); !slices.Equal(got, kept) {
		t.Fatalf("artifacts without a session = %v, want %v", got, kept)
	}
	after := queryLines(t, db, allArtifacts)
	for _, artifact := range artifacts {
		if !slices.Contains(after, artifact) {
			t.Fatalf("artifact %s changed: %v", artifact, after)
		}
	}
	if len(after) != len(artifacts)+len(kept) {
		t.Fatalf("artifacts = %v", after)
	}
	if got := queryLines(t, db, `SELECT id FROM session_artifacts WHERE session_id <> folder
		OR (session_id IS NULL AND folder NOT IN (SELECT session_id FROM kept_artifact_sessions))`); len(got) != 0 {
		t.Fatalf("artifacts in no known folder = %v", got)
	}
	requireSoundDatabase(t, db)

	downTo(t, db, version-1)
	same("after going back")
}

func TestOpenCopiesTheDatabaseBeforeArtifactsLeaveTheirSessions(t *testing.T) {
	version := migrationNamed(t, "_artifacts_without_session.sql")
	dataDir := t.TempDir()
	db := openMigratedDatabaseCopyAt(t, dataDir, artifactVersionsByIDMigration(t)-1, pragmas)
	seedArtifactVersionsByPath(t, db)
	upTo(t, db, version-1)
	versions := queryLines(t, db, versionsByArtifact)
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
	saved := openRawDatabase(t, filepath.Join(dataDir, "ao.db"))
	if got := queryLines(t, saved, versionsByArtifact); !slices.Equal(got, versions) {
		t.Fatalf("versions = %v, want %v", got, versions)
	}
	restored := t.TempDir()
	body, err := os.ReadFile(databaseCopyPath(dataDir))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(restored, "ao.db"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	old := openRawDatabase(t, filepath.Join(restored, "ao.db"))
	var applied int64
	if err := old.QueryRow(`SELECT MAX(version_id) FROM goose_db_version`).Scan(&applied); err != nil || applied >= version {
		t.Fatalf("the copy has migration %d applied, %v", applied, err)
	}
	if got := queryLines(t, old, versionsByArtifact); !slices.Equal(got, versions) {
		t.Fatalf("versions in the copy = %v, want %v", got, versions)
	}
}

// An update that keeps failing halfway keeps the copy made before it started: a
// later one would hold a half-updated database no build can go back to.
func TestOpenKeepsTheDatabaseCopyUntilTheUpdateFinishes(t *testing.T) {
	first := artifactVersionsByIDMigration(t)
	dataDir := t.TempDir()
	path, target := filepath.Join(dataDir, "ao.db"), databaseCopyPath(dataDir)
	db := openMigratedDatabaseCopyAt(t, dataDir, first-1, pragmas)
	seedArtifactVersionsByPath(t, db)
	versions := queryLines(t, db, versionsByPath)
	// Each artifact migration fails while the table it builds exists.
	mustExec(t, db, `CREATE TABLE session_artifact_versions_next (id TEXT)`)
	mustExec(t, db, `CREATE TABLE session_artifacts_next (id TEXT)`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("from an earlier update"), 0o600); err != nil {
		t.Fatal(err)
	}
	exec := func(path string, statements ...string) {
		t.Helper()
		db := openRawDatabase(t, path)
		for _, statement := range statements {
			mustExec(t, db, statement)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}
	failToOpen := func() {
		t.Helper()
		if store, err := Open(dataDir); err == nil {
			_ = store.Close()
			t.Fatal("the blocked update succeeded")
		}
	}
	requireCopyBeforeUpdate := func(sessions int) {
		t.Helper()
		body, err := os.ReadFile(target)
		if err != nil {
			t.Fatal(err)
		}
		opened := filepath.Join(t.TempDir(), "ao.db")
		if err := os.WriteFile(opened, body, 0o600); err != nil {
			t.Fatal(err)
		}
		db := openRawDatabase(t, opened)
		var applied int64
		var count int
		if err := db.QueryRow(`SELECT (SELECT MAX(version_id) FROM goose_db_version), (SELECT COUNT(*) FROM sessions)`).Scan(&applied, &count); err != nil {
			t.Fatal(err)
		}
		if applied >= first || count != sessions || !slices.Equal(queryLines(t, db, versionsByPath), versions) {
			t.Fatalf("the copy has migration %d applied and %d sessions; want the database from before the update, with %d", applied, count, sessions)
		}
	}

	addSession := func(n int) {
		t.Helper()
		exec(path, fmt.Sprintf(`INSERT INTO sessions (id, project_id, kind, num, created_at, updated_at, activity_last_at)
			VALUES ('web-%[1]d', 'web', 'worker', %[1]d, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`, n))
	}

	// Nothing is migrated yet, so the older build still works on the database.
	failToOpen()
	requireCopyBeforeUpdate(2)
	addSession(3)
	failToOpen()
	requireCopyBeforeUpdate(3)

	exec(path, `DROP TABLE session_artifact_versions_next`)
	for range 3 {
		failToOpen()
		requireCopyBeforeUpdate(3)
	}

	// Someone goes back with the copy, works on, and updates again: that needs a
	// new copy, with their new work in it.
	body, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := os.Remove(path + suffix); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	addSession(4)
	for range 2 {
		failToOpen()
		requireCopyBeforeUpdate(4)
	}

	exec(path, `DROP TABLE session_artifacts_next`)
	store, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	requireCopyBeforeUpdate(4)
	if left := queryLines(t, openRawDatabase(t, path), `SELECT name FROM sqlite_master WHERE name = 'unfinished_update'`); len(left) != 0 {
		t.Fatal("the finished update is still recorded as unfinished")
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
