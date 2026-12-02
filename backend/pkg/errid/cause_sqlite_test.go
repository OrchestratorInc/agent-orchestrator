package errid_test

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// openSQLite opens path with the driver the daemon uses, one connection, no
// busy wait, so a held write lock fails at once.
func openSQLite(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout(0)")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func mustExec(t *testing.T, db *sql.DB, queries ...string) {
	t.Helper()
	for _, q := range queries {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
}

// Every case raises the failure against a real database file.
func TestSharedCauseReadsSQLiteResultCodes(t *testing.T) {
	t.Run("full", func(t *testing.T) {
		db := openSQLite(t, filepath.Join(t.TempDir(), "a.db"))
		mustExec(t, db, "PRAGMA page_size=512", "CREATE TABLE t(x BLOB)", "PRAGMA max_page_count=3")
		_, err := db.Exec("INSERT INTO t VALUES(randomblob(100000))")
		assertCause(t, err, errid.CauseDiskFull)
	})
	t.Run("busy", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "a.db")
		holder := openSQLite(t, path)
		mustExec(t, holder, "CREATE TABLE t(x)")
		tx, err := holder.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback() }()
		if _, err := tx.Exec("INSERT INTO t VALUES(1)"); err != nil {
			t.Fatal(err)
		}
		_, err = openSQLite(t, path).Exec("INSERT INTO t VALUES(2)")
		assertCause(t, err, errid.CauseLocked)
	})
	t.Run("read-only file", func(t *testing.T) {
		if runtime.GOOS == "windows" || os.Geteuid() == 0 {
			t.Skip("file modes do not stop this user writing")
		}
		path := filepath.Join(t.TempDir(), "a.db")
		mustExec(t, openSQLite(t, path), "CREATE TABLE t(x)")
		if err := os.Chmod(path, 0o444); err != nil {
			t.Fatal(err)
		}
		_, err := openSQLite(t, path).Exec("INSERT INTO t VALUES(1)")
		assertCause(t, err, errid.CauseReadOnly)
	})
	t.Run("not a database", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "a.db")
		if err := os.WriteFile(path, []byte("this is not a sqlite database, only text that fills a header"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := openSQLite(t, path).Exec("SELECT * FROM sqlite_master")
		assertCause(t, err, errid.CauseDataCorrupt)
	})
	t.Run("folder missing", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "missing", "a.db")
		_, err := openSQLite(t, path).Exec("CREATE TABLE t(x)")
		assertCause(t, err, errid.CauseNotFound)
	})
	t.Run("wrapped", func(t *testing.T) {
		db := openSQLite(t, filepath.Join(t.TempDir(), "a.db"))
		mustExec(t, db, "PRAGMA page_size=512", "CREATE TABLE t(x BLOB)", "PRAGMA max_page_count=3")
		_, err := db.Exec("INSERT INTO t VALUES(randomblob(100000))")
		assertCause(t, fmt.Errorf("record session: %w", err), errid.CauseDiskFull)
	})
}

// codeError has a Code method but is not the SQLite driver's error.
type codeError struct{}

func (codeError) Error() string { return "other" }
func (codeError) Code() int     { return 13 }

func TestSharedCauseIgnoresOtherCodeErrors(t *testing.T) {
	if got := errid.SharedCause(codeError{}); got != 0 {
		t.Fatalf("SharedCause(non-SQLite Code()) = %d, want 0", got)
	}
}

func assertCause(t *testing.T, err error, want errid.Cause) {
	t.Helper()
	if err == nil {
		t.Fatal("the SQLite operation succeeded; want a failure")
	}
	if got := errid.SharedCause(err); got != want {
		t.Fatalf("SharedCause(%T %v) = %d, want %d", err, err, got, want)
	}
}
