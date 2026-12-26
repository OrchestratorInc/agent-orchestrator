package sqlite

import (
	"context"
	"database/sql"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"time"

	moderncsqlite "modernc.org/sqlite"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// databaseCopyPath is where the only copy of ao.db this package makes is kept.
// The next update that needs a copy replaces it, once this one has finished.
func databaseCopyPath(dataDir string) string {
	return filepath.Join(dataDir, "backups", "ao-before-update.db")
}

// copyBeforeArtifactVersionsMove saves a copy of ao.db before an update that
// rebuilds its artifact versions, before any migration or repair runs, so the
// copy is one the build that wrote it can open. Without the copy the database
// is not updated. A start that continues an unfinished update keeps the copy
// made before it: a new one would hold a half-updated database.
func copyBeforeArtifactVersionsMove(ctx context.Context, db *sql.DB, dataDir string) error {
	var rebuilds bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pragma_table_info('session_artifact_versions'))
		AND NOT EXISTS (SELECT 1 FROM pragma_table_info('session_artifacts') WHERE name = 'folder')`).Scan(&rebuilds); err != nil {
		return errors.Errorf("inspect artifact versions: %w", err)
	}
	if !rebuilds {
		return nil
	}
	var hasVersions bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM session_artifact_versions)`).Scan(&hasVersions); err != nil {
		return errors.Errorf("inspect artifact versions: %w", err)
	}
	if !hasVersions {
		return nil
	}
	target := databaseCopyPath(dataDir)
	if kept, err := copyOfUnfinishedUpdate(ctx, db, target); err != nil {
		return errors.Errorf("inspect unfinished update: %w", err)
	} else if kept {
		slog.Info("continuing an unfinished database update; keeping the copy made before it", "path", target)
		return nil
	}
	if err := finishUpdate(ctx, db); err != nil {
		return err
	}
	var bytes int64
	if err := db.QueryRowContext(ctx, `SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()`).Scan(&bytes); err != nil {
		return errors.Errorf("read database size: %w", err)
	}
	started := time.Now()
	if err := copyDatabase(ctx, db, target); err != nil {
		return errors.Errorf("could not save a copy of the database before updating it, so nothing was changed; "+
			"the copy goes to %s and needs about %d MB free: %w", target, bytes>>20+1, err)
	}
	if _, err := db.ExecContext(ctx, `CREATE TABLE unfinished_update AS SELECT MAX(id) AS last_migration FROM goose_db_version`); err != nil {
		return errors.Errorf("record the started update: %w", err)
	}
	slog.Info("saved a copy of the database before updating it", "path", target, "bytes", bytes, "duration", time.Since(started))
	return nil
}

// copyOfUnfinishedUpdate reports whether target is the copy made before an
// update that has changed the database and not finished. Until a migration
// commits, or once the copy is restored, the database has no more than the copy.
func copyOfUnfinishedUpdate(ctx context.Context, db *sql.DB, target string) (bool, error) {
	var started bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'unfinished_update')`).Scan(&started); err != nil || !started {
		return false, err
	}
	var changed bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM unfinished_update WHERE last_migration <> (SELECT MAX(id) FROM goose_db_version))`).Scan(&changed); err != nil || !changed {
		return false, err
	}
	_, err := os.Stat(target)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// finishUpdate forgets that an update started, so the next one makes its own copy.
func finishUpdate(ctx context.Context, db *sql.DB) error {
	if _, err := db.ExecContext(ctx, `DROP TABLE IF EXISTS unfinished_update`); err != nil {
		return errors.Errorf("clear the unfinished update: %w", err)
	}
	return nil
}

func copyDatabase(ctx context.Context, db *sql.DB, target string) (err error) {
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	partial := target + ".partial"
	removePartial := func() error {
		var errs []error
		for _, suffix := range []string{"", "-journal", "-wal", "-shm"} {
			if err := os.Remove(partial + suffix); err != nil && !errors.Is(err, os.ErrNotExist) {
				errs = append(errs, err)
			}
		}
		return errors.Join(errs...)
	}
	if err := removePartial(); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = removePartial()
		}
	}()
	// SQLite would create the file readable by others.
	file, err := os.OpenFile(partial, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	if err := conn.Raw(func(raw any) error {
		if wrapped, ok := raw.(*timestampConn); ok {
			raw = wrapped.sqliteConn
		}
		source, ok := raw.(interface {
			NewBackup(string) (*moderncsqlite.Backup, error)
		})
		if !ok {
			return errors.New("sqlite driver cannot copy a database")
		}
		uri := url.URL{Path: partial}
		backup, err := source.NewBackup("file:" + uri.EscapedPath())
		if err != nil {
			return err
		}
		if _, err := backup.Step(-1); err != nil {
			_ = backup.Finish()
			return err
		}
		return backup.Finish()
	}); err != nil {
		return err
	}
	return os.Rename(partial, target)
}
