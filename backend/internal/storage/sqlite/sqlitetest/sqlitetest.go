// Package sqlitetest provides isolated, fully migrated SQLite stores for tests.
package sqlitetest

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

var databaseTemplate struct {
	sync.Once
	data []byte
	err  error
}

// Open returns a store cloned from a database migrated once for the current
// test binary. dataDir may contain unrelated fixture files, but it must not
// already contain ao.db. Tests that exercise migration behavior should continue
// to call sqlite.Open directly with an empty directory.
func Open(dataDir string) (*sqlite.Store, error) {
	template, err := templateDatabase()
	if err != nil {
		return nil, fmt.Errorf("build migrated template: %w", err)
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, fmt.Errorf("create data dir: %w", err)
	}
	dbPath := filepath.Join(dataDir, "ao.db")
	if err := writeExclusive(dbPath, template); err != nil {
		return nil, fmt.Errorf("clone migrated template: %w", err)
	}

	// Fast path: skip all Goose migration/repair/reconciliation — the cloned
	// database was fully migrated by buildTemplateDatabase and its schema
	// version is verified by OpenPreMigrated before opening the pools.
	store, err := sqlite.OpenPreMigrated(dataDir)
	if err != nil {
		return nil, fmt.Errorf("open cloned store: %w", err)
	}
	return store, nil
}

// MustOpen returns an isolated store and registers its cleanup with t.
func MustOpen(t testing.TB) *sqlite.Store {
	t.Helper()
	return MustOpenAt(t, t.TempDir())
}

// MustOpenAt is MustOpen for callers that also use dataDir for other fixtures.
func MustOpenAt(t testing.TB, dataDir string) *sqlite.Store {
	t.Helper()

	store, err := Open(dataDir)
	if err != nil {
		t.Fatalf("open cloned SQLite test store: %v", err)
	}
	t.Cleanup(func() {
		if err := store.Close(); err != nil {
			t.Errorf("close cloned SQLite test store: %v", err)
		}
	})
	return store
}

// NewerSchemaVersion is the migration MustCreateNewerSchemaAt records: a
// YYYYMMDDHHMMSSsss ID in the year 9999, above any migration this build embeds.
const NewerSchemaVersion int64 = 99991231235959999

// MustCreateNewerSchemaAt prepares dataDir with a fully migrated ao.db whose
// goose ledger also records NewerSchemaVersion, as if a newer AO had migrated
// it. sqlite.Open refuses such a database.
func MustCreateNewerSchemaAt(t testing.TB, dataDir string) {
	t.Helper()
	store, err := Open(dataDir)
	if err != nil {
		t.Fatalf("create migrated database: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close migrated database: %v", err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ao.db"))
	if err != nil {
		t.Fatalf("open database to mark it newer: %v", err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)`, NewerSchemaVersion); err != nil {
		t.Fatalf("record newer migration: %v", err)
	}
}

func templateDatabase() ([]byte, error) {
	databaseTemplate.Do(func() {
		if cacheDir := os.Getenv("AO_TEST_SQLITE_CACHE_DIR"); cacheDir != "" {
			if hash, ok := migrationsContentHash(); ok {
				// Key template.db by the SHA-256 of schema_snapshot.sql and migrations/*.sql so a
				// reused local AO_TEST_SQLITE_CACHE_DIR never serves a stale schema.
				cachePath := filepath.Join(filepath.Clean(cacheDir), "template-"+hash+".db")
				if data, err := os.ReadFile(cachePath); err == nil {
					databaseTemplate.data = data
					return
				}
				data, err := buildTemplateDatabase()
				databaseTemplate.data, databaseTemplate.err = data, err
				if err == nil {
					_ = writeAtomicCacheFile(cachePath, data)
				}
				return
			}
		}
		databaseTemplate.data, databaseTemplate.err = buildTemplateDatabase()
	})
	return databaseTemplate.data, databaseTemplate.err
}

func migrationsContentHash() (string, bool) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		return "", false
	}
	migrationsDir := filepath.Join(filepath.Dir(file), "..", "migrations")
	entries, err := os.ReadDir(migrationsDir)
	if err != nil {
		return "", false
	}
	snapshot, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "schema_snapshot.sql"))
	if err != nil {
		return "", false
	}
	h := sha256.New()
	_, _ = h.Write(snapshot)
	count := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(migrationsDir, entry.Name()))
		if err != nil {
			return "", false
		}
		_, _ = h.Write([]byte(entry.Name()))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write(data)
		_, _ = h.Write([]byte{0})
		count++
	}
	if count == 0 {
		return "", false
	}
	return hex.EncodeToString(h.Sum(nil))[:16], true
}

func writeAtomicCacheFile(dst string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o750); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".tmp-template-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func buildTemplateDatabase() ([]byte, error) {
	dataDir, err := os.MkdirTemp("", "ao-sqlite-test-template-")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(dataDir) }()

	store, err := sqlite.Open(dataDir)
	if err != nil {
		return nil, fmt.Errorf("migrate template: %w", err)
	}
	if err := store.Close(); err != nil {
		return nil, fmt.Errorf("close template: %w", err)
	}

	data, err := os.ReadFile(filepath.Join(dataDir, "ao.db"))
	if err != nil {
		return nil, fmt.Errorf("read template: %w", err)
	}
	return data, nil
}

func writeExclusive(path string, data []byte) (err error) {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := file.Close(); err == nil {
			err = closeErr
		}
	}()
	written, err := file.Write(data)
	if err == nil && written != len(data) {
		err = io.ErrShortWrite
	}
	return err
}
