package opencode

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/nativeconfig"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"

	moderncsqlite "modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

const v2DataHomeDirName = "opencode-v2-home"

// V2DatabaseName is the filename used in both the private store and its snapshots.
const V2DatabaseName = "opencode.db"

// V2DatabasePath pins the existing database without redirecting XDG tools.
func V2DatabasePath(home string) string {
	return filepath.Join(home, "opencode", V2DatabaseName)
}

// V2StoreEnv selects the private store for an OpenCode 2 process.
func V2StoreEnv(home string) []string {
	return []string{"OPENCODE_DB=" + V2DatabasePath(home)}
}

func v2SourceDatabase(store, name string) string {
	switch {
	case name == ":memory:":
		return ""
	case filepath.IsAbs(name):
		return filepath.Clean(name)
	case name == "":
		name = V2DatabaseName
	}
	return filepath.Join(store, name)
}

// v2LegacyDatabaseBusyTimeout bounds how long the migration waits for a legacy
// database another OpenCode process holds exclusively. The copy budget covers a
// large store; this one is short so a locked database fails with recovery
// guidance instead of consuming the whole budget.
var v2LegacyDatabaseBusyTimeout = 10 * time.Second

// V2DataHome locates the private OpenCode 2 store under the user's data home.
func V2DataHome() (string, error) {
	parent := strings.TrimSpace(os.Getenv("XDG_DATA_HOME"))
	if parent != "" && !filepath.IsAbs(parent) {
		return "", errors.Errorf("opencode: XDG_DATA_HOME must be absolute, got %q", parent)
	}
	if filepath.Base(parent) == v2DataHomeDirName {
		return filepath.Clean(parent), nil
	}
	if parent == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", errors.Errorf("opencode: resolve absolute user data home: %w", err)
		}
		if !filepath.IsAbs(home) {
			return "", errors.Errorf("opencode: user data home must be absolute, got %q", home)
		}
		parent = filepath.Join(home, ".local", "share")
	}
	return filepath.Join(parent, v2DataHomeDirName), nil
}

// V2NPMPrefix is the private npm prefix OpenCode 2 installs into so its
// `opencode` executable never replaces the OpenCode 1 one on PATH.
func V2NPMPrefix() (string, error) {
	home, err := V2DataHome()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "npm"), nil
}

// V2NPMBinDir is where npm places executables for V2NPMPrefix.
func V2NPMBinDir() (string, error) {
	prefix, err := V2NPMPrefix()
	if err != nil {
		return "", err
	}
	if runtime.GOOS == "windows" {
		return prefix, nil
	}
	return filepath.Join(prefix, "bin"), nil
}

// V2InstallerHome is the HOME the official OpenCode 2 installer runs with. The
// installer always writes $HOME/.opencode/bin/opencode, which is where OpenCode
// 1's installer puts its own executable, so AO gives it a private home instead.
func V2InstallerHome() (string, error) {
	home, err := V2DataHome()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "installer"), nil
}

// V2InstallerBinDir is where the official installer places executables for
// V2InstallerHome.
func V2InstallerBinDir() (string, error) {
	home, err := V2InstallerHome()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".opencode", "bin"), nil
}

// homebrewDefaultPrefixes are Homebrew's standard install prefixes.
var homebrewDefaultPrefixes = []string{"/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"}

// homebrewOptBinaries returns formula's opt link to its opencode executable
// (<prefix>/opt/<formula>/bin/opencode) under the default prefixes and a
// custom one, taken from HOMEBREW_PREFIX or the brew on PATH
// (<prefix>/bin/brew). The opt link exists whether or not the formula is
// linked into <prefix>/bin.
func homebrewOptBinaries(formula string) []string {
	if runtime.GOOS == "windows" {
		return nil // Homebrew does not run on Windows.
	}
	var candidates []string
	add := func(prefix string) {
		if prefix == "" || !filepath.IsAbs(prefix) {
			return
		}
		candidate := filepath.ToSlash(filepath.Join(prefix, "opt", formula, "bin", "opencode"))
		if !slices.Contains(candidates, candidate) {
			candidates = append(candidates, candidate)
		}
	}
	for _, prefix := range homebrewDefaultPrefixes {
		add(prefix)
	}
	add(strings.TrimSpace(os.Getenv("HOMEBREW_PREFIX")))
	if brew, err := exec.LookPath("brew"); err == nil {
		add(filepath.Dir(filepath.Dir(brew)))
	}
	return candidates
}

// v2HomebrewCandidates are the opencode-v2 formula's opt links. AO unlinks the
// formula after installing it, so its executable never takes over
// <prefix>/bin/opencode, and resolves it through the opt link instead.
func v2HomebrewCandidates() []string { return homebrewOptBinaries("opencode-v2") }

// v1HomebrewCandidates are the opencode formula's opt links. They keep
// OpenCode 1 resolvable while its <prefix>/bin link is briefly removed so the
// opencode-v2 formula (which conflicts with it) can be installed.
func v1HomebrewCandidates() []string { return homebrewOptBinaries("opencode") }

var v2DataMigrationLock = make(chan struct{}, 1)

// PrepareV2DataHome returns the isolated OpenCode 2 data home after copying a
// pre-isolation OpenCode store into it once. The legacy store is left intact
// for OpenCode 1; an existing isolated store is never overwritten.
func PrepareV2DataHome(ctx context.Context) (string, error) {
	select {
	case v2DataMigrationLock <- struct{}{}:
		defer func() { <-v2DataMigrationLock }()
	case <-ctx.Done():
		return "", ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}

	destinationHome, err := V2DataHome()
	if err != nil {
		return "", err
	}
	legacyHome := filepath.Dir(destinationHome)
	if filepath.Base(legacyHome) == v2DataHomeDirName {
		return destinationHome, nil
	}
	source := filepath.Join(legacyHome, "opencode")
	destination := filepath.Join(destinationHome, "opencode")
	if dest, err := os.Stat(destination); err == nil {
		if src, err := os.Stat(source); err == nil && os.SameFile(src, dest) {
			return "", errors.New("opencode: isolated and legacy data stores are the same directory")
		}
		return destinationHome, nil
	} else if !os.IsNotExist(err) {
		return "", errors.Errorf("opencode: inspect isolated data store: %w", err)
	}
	_, err = os.Stat(source)
	sourceDirMissing := os.IsNotExist(err)
	databasePath := v2SourceDatabase(source, os.Getenv("OPENCODE_DB"))
	if sourceDirMissing && databasePath != "" {
		// The configured SQLite file can live outside the regular data tree.
		_, err = os.Stat(databasePath)
	}
	switch {
	case os.IsNotExist(err):
		// OpenCode creates its native data directory, but an absolute OPENCODE_DB needs an existing parent.
		if err := os.MkdirAll(destination, 0o700); err != nil {
			return "", errors.Errorf("opencode: create database directory: %w", err)
		}
		return destinationHome, nil
	case err != nil && sourceDirMissing:
		return "", errors.Errorf("opencode: inspect legacy database: %w", err)
	case err != nil:
		return "", errors.Errorf("opencode: inspect legacy data store: %w", err)
	}
	if err := os.MkdirAll(destinationHome, 0o700); err != nil {
		return "", errors.Errorf("opencode: create isolated data home: %w", err)
	}
	staging, err := os.MkdirTemp(destinationHome, ".opencode-migration-")
	if err != nil {
		return "", errors.Errorf("opencode: stage legacy data migration: %w", err)
	}
	if sourceDirMissing {
		err = snapshotSQLiteDatabase(ctx, databasePath, filepath.Join(staging, V2DatabaseName))
	} else {
		err = copyTree(ctx, source, staging)
	}
	if err != nil {
		cleanupErr := os.RemoveAll(staging)
		return "", errors.Join(legacyStoreMigrationError(ctx, source, err), cleanupErr)
	}
	if err := os.Rename(staging, destination); err != nil {
		if _, statErr := os.Stat(destination); statErr == nil {
			if cleanupErr := os.RemoveAll(staging); cleanupErr != nil {
				return "", errors.Errorf("opencode: remove redundant migration staging: %w", cleanupErr)
			}
			return destinationHome, nil
		}
		cleanupErr := os.RemoveAll(staging)
		return "", errors.Join(errors.Errorf("opencode: activate migrated data store: %w", err), cleanupErr)
	}
	return destinationHome, nil
}

// legacyToolCacheDir is the data-store subdirectory opencode downloads tools
// into; the migration leaves it behind.
const legacyToolCacheDir = "bin"

// legacyWorktreeDir is the data-store subdirectory holding the git worktrees
// opencode creates. The migration leaves it behind: the database records their
// original absolute paths, so a copy would never be used.
const legacyWorktreeDir = "worktree"

// legacyStoreMigrationError explains an aborted copy in terms a user can act
// on. The legacy store is only ever read, so retrying is always safe.
func legacyStoreMigrationError(ctx context.Context, source string, err error) error {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return errors.Errorf("opencode: copy legacy data store timed out before it finished: %w; %s was left unchanged, so retrying is safe (quit any running OpenCode 1 process first so its database can be snapshotted)", err, source)
	}
	return errors.Errorf("opencode: copy legacy data store: %w", err)
}

func copyTree(ctx context.Context, source, destination string) error {
	sourceRoot, err := os.OpenRoot(source)
	if err != nil {
		return err
	}
	destinationRoot, err := os.OpenRoot(destination)
	if err != nil {
		return errors.Join(err, sourceRoot.Close())
	}
	var vanished vanishedLegacyEntries
	databasePath := v2SourceDatabase(source, os.Getenv("OPENCODE_DB"))
	walkErr := filepath.Walk(source, func(path string, info os.FileInfo, walkErr error) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		if walkErr != nil {
			if relative != "." && errors.Is(walkErr, os.ErrNotExist) {
				vanished.add(relative)
				return nil
			}
			return walkErr
		}
		if info.IsDir() {
			if relative == "." {
				return nil
			}
			// Full of node_modules/.bin symlinks, and OpenCode 2 downloads it again.
			if relative == legacyToolCacheDir {
				return filepath.SkipDir
			}
			// Project checkouts, which can hold any number of symlinks and dependencies.
			if relative == legacyWorktreeDir {
				return filepath.SkipDir
			}
			return destinationRoot.Mkdir(relative, info.Mode().Perm())
		}
		// SQLite snapshots include committed WAL contents. Never copy raw
		// pages or sidecars for either the default or the configured database.
		isDatabase := func(db string) bool {
			return db != "" && (path == db || path == db+"-wal" || path == db+"-shm" || path == db+"-journal")
		}
		if isDatabase(filepath.Join(source, V2DatabaseName)) || isDatabase(databasePath) {
			return nil
		}
		if !info.Mode().IsRegular() {
			return errors.Errorf("unsupported legacy data entry %q", path)
		}
		input, err := sourceRoot.Open(relative)
		if errors.Is(err, os.ErrNotExist) {
			vanished.add(relative)
			return nil
		}
		if err != nil {
			return err
		}
		output, err := destinationRoot.OpenFile(relative, os.O_CREATE|os.O_EXCL|os.O_WRONLY, info.Mode().Perm())
		if err != nil {
			_ = input.Close()
			return err
		}
		copyErr := copyFileContext(ctx, output, input)
		inputCloseErr := input.Close()
		closeErr := output.Close()
		if copyErr != nil {
			return copyErr
		}
		if inputCloseErr != nil {
			return inputCloseErr
		}
		return closeErr
	})
	vanished.log(ctx)
	closeErr := errors.Join(sourceRoot.Close(), destinationRoot.Close())
	if walkErr != nil || closeErr != nil {
		return errors.Join(walkErr, closeErr)
	}
	// Every entry of a store deleted mid-walk is skipped as vanished. Don't let
	// that near-empty copy become the permanent OpenCode 2 store.
	if _, err := os.Stat(source); err != nil {
		return errors.Errorf("legacy data store vanished during migration: %w", err)
	}
	if databasePath == "" {
		return nil
	}
	if _, err := os.Stat(databasePath); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	if err := snapshotSQLiteDatabase(ctx, databasePath, filepath.Join(destination, "opencode.db")); err != nil {
		return errors.Errorf("snapshot legacy database: %w", err)
	}
	return nil
}

// maxVanishedLegacyExamples bounds the paths in the summary: OpenCode can prune
// thousands of expired shell output files during one copy.
const maxVanishedLegacyExamples = 5

// vanishedLegacyEntries tallies entries that disappeared after they were listed.
// The legacy store stays live during the migration: OpenCode prunes its own shell
// output, so one deleted file must not abort the copy and block every OpenCode 2
// start. The migration runs once, so a skipped entry stays out of the new store.
type vanishedLegacyEntries struct {
	count    int
	examples []string
}

func (v *vanishedLegacyEntries) add(relative string) {
	v.count++
	if len(v.examples) < maxVanishedLegacyExamples {
		v.examples = append(v.examples, relative)
	}
}

func (v *vanishedLegacyEntries) log(ctx context.Context) {
	if v.count == 0 {
		return
	}
	slog.Default().WarnContext(ctx, "opencode: legacy data entries vanished during migration; skipped them", "count", v.count, "examples", v.examples)
}

func copyFileContext(ctx context.Context, destination io.Writer, source io.Reader) error {
	buffer := make([]byte, 128*1024)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		read, readErr := source.Read(buffer)
		if read > 0 {
			if _, err := destination.Write(buffer[:read]); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func snapshotSQLiteDatabase(ctx context.Context, source, destination string) error {
	db, err := sql.Open("sqlite", ReadOnlyDSN(source, 0))
	if err != nil {
		return err
	}
	busySince := time.Now()
	for {
		_, snapshotErr := db.ExecContext(ctx, `VACUUM INTO ?`, destination)
		if snapshotErr == nil {
			return db.Close()
		}
		if err := ctx.Err(); err != nil {
			return errors.Join(err, db.Close())
		}
		var sqliteErr *moderncsqlite.Error
		if !errors.As(snapshotErr, &sqliteErr) || sqliteErr.Code()&0xff != sqlite3.SQLITE_BUSY {
			return errors.Join(snapshotErr, db.Close())
		}
		if time.Since(busySince) > v2LegacyDatabaseBusyTimeout {
			return errors.Join(errors.Errorf("legacy database is locked by another OpenCode process for more than %s; quit OpenCode 1 and retry: %w", v2LegacyDatabaseBusyTimeout, snapshotErr), db.Close())
		}
		if err := os.Remove(destination); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.Join(err, db.Close())
		}
		select {
		case <-ctx.Done():
			return errors.Join(ctx.Err(), db.Close())
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func v2SessionMediaHashes(ctx context.Context, home, id string) ([]string, error) {
	if _, err := os.Stat(V2DatabasePath(home)); os.IsNotExist(err) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", ReadOnlyDSN(V2DatabasePath(home), 100))
	if err != nil {
		return nil, err
	}
	defer func() { _ = db.Close() }()
	var hasRefs bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='blob_ref_v2')`).Scan(&hasRefs); err != nil || !hasRefs {
		return nil, err
	}
	rows, err := db.QueryContext(ctx, `SELECT DISTINCT b.hash FROM blob_ref_v2 r LEFT JOIN blob_v2 b ON b.id = r.blob_id
		WHERE r.session_id = ?`, id)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var hashes []string
	for rows.Next() {
		var hash string
		if err := rows.Scan(&hash); err != nil {
			return nil, err
		}
		if len(hash) != 64 || strings.Trim(hash, "0123456789abcdef") != "" {
			return nil, errors.New("opencode: invalid attachment hash")
		}
		hashes = append(hashes, hash)
	}
	return hashes, rows.Err()
}

// RestoreV2SessionMedia returns the expected hashes even when no old files need copying.
func RestoreV2SessionMedia(ctx context.Context, home, id string, env map[string]string, previousHomes ...string) ([]string, error) {
	hashes, err := v2SessionMediaHashes(ctx, home, id)
	if err != nil || len(hashes) == 0 {
		return nil, err
	}
	data, err := nativeconfig.Resolve(env, "XDG_DATA_HOME", filepath.Join(".local", "share"))
	if err != nil {
		return hashes, err
	}
	if !filepath.IsAbs(data) {
		return hashes, errors.New("opencode: session data home must be absolute")
	}
	if len(previousHomes) == 0 {
		previousHomes = []string{home}
	}
	var restoreErr error
	for _, previous := range previousHomes {
		if data != previous {
			restoreErr = errors.Join(restoreErr, restoreV2Blobs(ctx, previous, data, hashes))
		}
	}
	return hashes, restoreErr
}

func restoreV2Blobs(ctx context.Context, previous, data string, hashes []string) error {
	source, err := os.OpenRoot(filepath.Join(previous, "opencode", "blobs"))
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = source.Close() }()
	target, err := os.OpenRoot(data)
	if err != nil {
		return err
	}
	defer func() { _ = target.Close() }()
	var restoreErr error
	for _, hash := range hashes {
		if err := restoreV2Blob(ctx, source, target, hash); err != nil && !errors.Is(err, os.ErrExist) {
			restoreErr = errors.Join(restoreErr, err)
		}
	}
	return restoreErr
}

func restoreV2Blob(ctx context.Context, source, target *os.Root, hash string) error {
	name := filepath.Join("opencode", "blobs", hash)
	if _, err := target.Lstat(name); !os.IsNotExist(err) {
		return err
	}
	info, err := source.Lstat(hash)
	if os.IsNotExist(err) || (err == nil && !info.Mode().IsRegular()) {
		return nil
	}
	if err != nil {
		return err
	}
	in, err := source.Open(hash)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	if err := target.MkdirAll(filepath.Dir(name), 0o700); err != nil {
		return err
	}
	tmp := filepath.Join(filepath.Dir(name), ".restore-"+rand.Text())
	out, err := target.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = target.Remove(tmp) }()
	digest := sha256.New()
	err = copyFileContext(ctx, io.MultiWriter(out, digest), in)
	if err := errors.Join(err, out.Close()); err != nil {
		return err
	}
	if fmt.Sprintf("%x", digest.Sum(nil)) != hash {
		return errors.New("opencode: attachment content does not match its filename")
	}
	return target.Link(tmp, name)
}

// V2SessionSnapshot stages the old override only for sessions missing from the canonical store.
func V2SessionSnapshot(ctx context.Context, home, database, id string) (string, error) {
	store := filepath.Join(home, "opencode")
	current := filepath.Join(store, V2DatabaseName)
	source := v2SourceDatabase(store, database)
	if source == "" || source == current {
		return "", nil
	}
	if exists, err := storeHasSession(ctx, current, "session_v2", id); exists || err != nil {
		return "", err
	}
	if exists, err := storeHasSession(ctx, source, "session_v2", id); !exists || err != nil {
		return "", err
	}
	return stageSnapshot(home, id, func(destination string) error { return snapshotSQLiteDatabase(ctx, source, destination) })
}

// V1SessionSnapshot stages an OpenCode 1 store that holds only session id:
// OpenCode 2 converts a whole store before it can use any session in it.
func V1SessionSnapshot(ctx context.Context, home, store, database, id string) (string, error) {
	source := v2SourceDatabase(store, database)
	if source == "" {
		return "", errors.Errorf("%w: no store in %s", ports.ErrOpenCodeHistoryGone, store)
	}
	if exists, err := storeHasSession(ctx, source, "session", id); err != nil {
		return "", err
	} else if !exists {
		return "", errors.Errorf("%w: %s is not in %s", ports.ErrOpenCodeHistoryGone, id, source)
	}
	return stageSnapshot(home, id, func(destination string) error { return copyV1Session(ctx, source, destination, id) })
}

func copyV1Session(ctx context.Context, source, destination, id string) (err error) {
	db, err := sql.Open("sqlite", destination)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, db.Close()) }()
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(ctx, `PRAGMA busy_timeout = 10000`); err != nil {
		return err
	}
	if _, err := db.ExecContext(ctx, `ATTACH ? AS v1`, ReadOnlyDSN(source, 0)); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	statements, err := v1SessionStatements(ctx, tx)
	if err != nil {
		return err
	}
	for _, statement := range statements {
		if _, err := tx.ExecContext(ctx, statement, id); err != nil {
			return errors.Errorf("opencode: copy session %s: %w", id, err)
		}
	}
	return tx.Commit()
}

func v1SessionStatements(ctx context.Context, tx *sql.Tx) ([]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT m.sql, CASE WHEN m.type = 'table' THEN format('INSERT INTO main."%w" SELECT * FROM v1."%w"', m.name, m.name) ||
		coalesce((SELECT ' WHERE ' || c.name || ' = ?1' FROM pragma_table_info(m.name, 'v1') AS c
			WHERE c.name IN ('session_id', 'aggregate_id') OR (m.name = 'session' AND c.name = 'id')), '') ELSE '' END
		FROM v1.sqlite_master AS m WHERE m.sql IS NOT NULL AND m.name NOT LIKE 'sqlite_%' ORDER BY m.type = 'table' DESC`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var statements []string
	for rows.Next() {
		var create, fill string
		if err := rows.Scan(&create, &fill); err != nil {
			return nil, err
		}
		statements = append(statements, create, fill)
	}
	return statements, rows.Err()
}

// V1SessionConverted relies on OpenCode 2 writing a session with all its messages at once.
func V1SessionConverted(ctx context.Context, snapshot, id string) (bool, error) {
	return storeHasSession(ctx, filepath.Join(snapshot, "opencode", V2DatabaseName), "session_v2", id)
}

// stageSnapshot names the copy after its session, so opening the session again
// replaces a copy that a killed daemon left behind.
func stageSnapshot(home, id string, copyTo func(destination string) error) (string, error) {
	snapshot := filepath.Join(home, ".session-source-"+id)
	if err := os.RemoveAll(snapshot); err != nil {
		return "", err
	}
	dir := filepath.Join(snapshot, "opencode")
	err := os.MkdirAll(dir, 0o700)
	if err == nil {
		err = copyTo(filepath.Join(dir, V2DatabaseName))
	}
	if err != nil {
		return "", errors.Join(err, os.RemoveAll(snapshot))
	}
	return snapshot, nil
}

func storeHasSession(ctx context.Context, path, table, id string) (bool, error) {
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() {
		return false, errors.New("opencode: session database is not a regular file")
	}
	db, err := sql.Open("sqlite", ReadOnlyDSN(path, 0))
	if err != nil {
		return false, err
	}
	defer func() { _ = db.Close() }()
	var exists bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)`, table).Scan(&exists); err != nil || !exists {
		return false, err
	}
	err = db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM `+table+` WHERE id = ?)`, id).Scan(&exists)
	return exists, err
}

// ReadOnlyDSN is the SQLite URI that opens path read-only. The path is escaped,
// so a "?", "#" or "%" in a data directory cannot end it early and drop
// mode=ro, which would open the user's store writable.
func ReadOnlyDSN(path string, busyTimeoutMillis int) string {
	u := url.URL{Path: filepath.ToSlash(path)}
	return fmt.Sprintf("file:%s?mode=ro&_pragma=busy_timeout(%d)", u.EscapedPath(), busyTimeoutMillis)
}
