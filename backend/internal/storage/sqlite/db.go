// Package sqlite owns SQLite connection setup and goose-managed schema
// migrations. Typed CRUD lives in the store subpackage; this package keeps the
// public Open entrypoint and compatibility aliases for callers.
package sqlite

import (
	"context"
	"database/sql"
	"embed"
	"io"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pressly/goose/v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	sqlitestore "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"

	// modernc.org/sqlite is the pure-Go (CGO-free) SQLite driver — chosen so the
	// daemon cross-compiles and ships as a static binary with no libsqlite/CGO
	// toolchain dependency, at the cost of some raw throughput vs a C-backed driver.
	_ "modernc.org/sqlite"
)

// Store is the SQLite-backed persistence layer.
type Store = sqlitestore.Store

// ErrSchemaNewer is returned (wrapped) by OpenWithSchemaPolicy, and so by Open,
// when ao.db records a migration newer than any this build embeds (a newer AO
// already migrated it) and the caller has not allowed a newer schema.
var ErrSchemaNewer = errors.New("database schema is newer than this AO build")

//go:embed migrations/*.sql
var migrationsFS embed.FS

// pragmas are applied on every connection open. WAL + NORMAL lets readers run
// concurrently with the writer; busy_timeout absorbs brief writer contention;
// foreign_keys enforces the cascades and the CDC triggers' lookups;
// journal_size_limit (32 MiB, per connection) makes the writer cut the -wal file
// back to that size when it resets the log, instead of leaving it at its
// high-water mark until the last connection closes;
// wal_autocheckpoint keeps the writer from running checkpoints itself until the
// log outgrows Store.StartCheckpoints.
var pragmas = "?_pragma=journal_mode(WAL)" +
	"&_pragma=busy_timeout(5000)" +
	"&_pragma=foreign_keys(ON)" +
	"&_pragma=synchronous(NORMAL)" +
	"&_pragma=journal_size_limit(33554432)" +
	"&_pragma=wal_autocheckpoint(" + strconv.Itoa(sqlitestore.WriterCheckpointPages) + ")"

const readOnlyPragmas = "?mode=ro" +
	"&_pragma=busy_timeout(5000)" +
	"&_pragma=foreign_keys(ON)"

// maxReaders caps the reader pool. Each connection keeps its own parsed copy of
// the schema, about 6 MB, which stays allocated while any connection is open.
const maxReaders = 2

// databaseURI preserves filesystem characters instead of interpreting them as
// SQLite URI parameters/fragments. Both pools and read-only opens must address
// the same literal file, including percent signs and Windows drive paths.
func databaseURI(dataDir string) string {
	file := url.URL{Path: filepath.Join(dataDir, "ao.db")}
	return "file:" + file.EscapedPath()
}

// An older raw file: URI may have stored this directory's data elsewhere. Do
// not silently replace that database with an empty one after fixing the URI.
func checkLegacyDatabasePath(dataDir string) error {
	intended := filepath.Join(dataDir, "ao.db")
	if _, err := os.Stat(intended); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.Errorf("inspect intended database: %w", err)
	}
	raw := intended
	if end := strings.IndexAny(raw, "?#"); end >= 0 {
		raw = raw[:end]
	}
	var decoded strings.Builder
	for i := 0; i < len(raw); i++ {
		if raw[i] == '%' && i+2 < len(raw) {
			if value, err := url.PathUnescape(raw[i : i+3]); err == nil {
				if value[0] == 0 {
					break
				}
				decoded.WriteString(value)
				i += 2
				continue
			}
		}
		decoded.WriteByte(raw[i])
	}
	legacy := decoded.String()
	if legacy == intended {
		return nil
	}
	info, err := os.Stat(legacy)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return errors.Errorf("inspect legacy database path: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	file, err := os.Open(legacy)
	if err != nil {
		return errors.Errorf("inspect legacy database: %w", err)
	}
	var header [16]byte
	n, readErr := io.ReadFull(file, header[:])
	_ = file.Close()
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return errors.Errorf("inspect legacy database: %w", readErr)
	}
	if n == len(header) && string(header[:]) == "SQLite format 3\x00" {
		return errors.Errorf("legacy SQLite path parsing stored data at %q; refusing to create an empty database at %q: stop Orchestrator and recover the legacy database explicitly before retrying", legacy, intended)
	}
	return nil
}

// timestampFenceTimeout bounds startup repair. A failed fence never publishes
// readers that could compare legacy timestamps as local wall-clock text.
const timestampFenceTimeout = 5 * time.Minute

type timestampOpenOptions struct {
	driver           string
	fenceBudget      time.Duration
	repairDone       chan<- struct{}
	allowNewerSchema bool
}

// Open opens (creating if absent) the SQLite database under dataDir and returns
// a Store. Beside the checkpoint connection (Store.StartCheckpoints) it uses TWO
// pools against the same file:
//
//   - a single WRITER connection (writeDB, MaxOpenConns=1): every write goes
//     here, so a write and the CDC triggers' subqueries it fires always see the
//     prior writes on the same connection (read-your-writes). This is required
//     because the pr/pr_checks triggers SELECT from sessions/pr to fill in the
//     event's project_id; a pooled writer could land that read on a connection
//     that hasn't caught up to the commit and read NULL.
//   - a READER pool (readDB, MaxOpenConns=maxReaders): all reads scale across
//     it; WAL readers see the latest committed snapshot.
//
// Open refuses a database a newer AO already migrated (ErrSchemaNewer) instead
// of running this build against a schema it does not know.
func Open(dataDir string) (*Store, error) {
	return OpenWithSchemaPolicy(dataDir, false)
}

// OpenWithSchemaPolicy is Open with the newer-schema refusal switchable. With
// allowNewerSchema set (config.Config.AllowNewerSchema, from the
// AO_ALLOW_NEWER_SCHEMA escape hatch for developers who switch branches on a
// shared data dir) a database a newer AO migrated opens anyway, and this build
// may misread its schema.
func OpenWithSchemaPolicy(dataDir string, allowNewerSchema bool) (*Store, error) {
	return openWithTimestampOptions(dataDir, timestampOpenOptions{driver: "ao-sqlite", fenceBudget: timestampFenceTimeout, allowNewerSchema: allowNewerSchema})
}

func openWithTimestampOptions(dataDir string, opts timestampOpenOptions) (*Store, error) {
	if opts.driver == "" {
		opts.driver = "ao-sqlite"
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, errors.Errorf("create data dir: %w", err)
	}
	if err := checkLegacyDatabasePath(dataDir); err != nil {
		return nil, err
	}
	dsn := databaseURI(dataDir) + pragmas

	writeDB, err := sql.Open(opts.driver, dsn)
	if err != nil {
		return nil, errors.Errorf("open sqlite writer: %w", err)
	}
	writeDB.SetMaxOpenConns(1)
	writeDB.SetMaxIdleConns(1)
	if !opts.allowNewerSchema {
		if err := refuseNewerSchema(writeDB, filepath.Join(dataDir, "ao.db")); err != nil {
			_ = writeDB.Close()
			return nil, err
		}
	}
	if err := copyBeforeArtifactVersionsMove(context.Background(), writeDB, dataDir); err != nil {
		_ = writeDB.Close()
		return nil, err
	}
	if err := migrate(writeDB); err != nil {
		_ = writeDB.Close()
		return nil, err
	}
	readDB, err := openTimestampReaders(opts.driver, dsn)
	if err != nil {
		_ = writeDB.Close()
		return nil, err
	}
	state := newTimestampRepairState()
	{
		started := time.Now()
		slog.Info("checking legacy timestamps before opening readers")
		ctx, cancel := context.WithTimeout(context.Background(), opts.fenceBudget)
		result, repairErr := runTimestampRepairState(ctx, writeDB, readDB, true, state)
		if repairErr == nil {
			repairErr = ctx.Err()
		}
		cancel()
		if repairErr != nil {
			_ = readDB.Close()
			_ = writeDB.Close()
			return nil, errors.Errorf("timestamp startup repair incomplete; committed batches retained: %w", repairErr)
		}
		slog.Info("timestamp startup fence completed", "duration", time.Since(started), "repaired", result.Repaired, "skipped", result.Skipped, "deleted", result.Deleted)
	}
	checkpointDB, err := sql.Open(opts.driver, dsn)
	if err != nil {
		_ = readDB.Close()
		_ = writeDB.Close()
		return nil, errors.Errorf("open sqlite checkpointer: %w", err)
	}
	checkpointDB.SetMaxOpenConns(1)
	store, err := withSearchIndexPools(dataDir, dsn, writeDB, readDB)
	if err != nil {
		_ = checkpointDB.Close()
		_ = readDB.Close()
		_ = writeDB.Close()
		return nil, err
	}
	store.StartCheckpoints(checkpointDB)
	store.StartTimestampRepair(func(ctx context.Context) error {
		if opts.repairDone != nil {
			defer close(opts.repairDone)
		}
		_, err := runTimestampRepairState(ctx, writeDB, readDB, false, state)
		return err
	})

	return store, nil
}

func openTimestampReaders(driverName, dsn string) (*sql.DB, error) {
	readDB, err := sql.Open(driverName, dsn)
	if err != nil {
		return nil, errors.Errorf("open sqlite reader: %w", err)
	}
	readDB.SetMaxOpenConns(maxReaders)
	readDB.SetMaxIdleConns(maxReaders)
	return readDB, nil
}

// withSearchIndex opens the reader pool beside an open, migrated writer, then
// the optional session search index (search_db.go).
//
// The index never decides whether the store opens: one that cannot be opened
// is recorded on the store (SessionSearchUnavailable) and search stays off,
// while every other read and write works as usual.
func withSearchIndex(dataDir, dsn string, writeDB *sql.DB) (*Store, error) {
	readDB, err := openTimestampReaders("ao-sqlite", dsn)
	if err != nil {
		return nil, err
	}
	return withSearchIndexPools(dataDir, dsn, writeDB, readDB)
}

func withSearchIndexPools(dataDir, dsn string, writeDB, readDB *sql.DB) (*Store, error) {
	store := sqlitestore.NewStore(writeDB, readDB)

	if sessionSearchSwitchedOff() {
		store.SetSearchUnavailable(errSessionSearchOff)
		return store, nil
	}
	searchDB, reset, err := openSearchWriter(dataDir, writeDB)
	if err != nil {
		store.SetSearchUnavailable(errors.Errorf("open session search index: %w", err))
		return store, nil
	}
	searchReaders, err := openSearchReaders(dataDir, dsn)
	if err != nil {
		_ = searchDB.Close()
		store.SetSearchUnavailable(errors.Errorf("open session search readers: %w", err))
		return store, nil
	}
	store.SetSearchIndex(searchDB, searchReaders, reset)
	return store, nil
}

// OpenReadOnly opens an existing SQLite database under dataDir without creating
// the directory, opening a writable connection, or running migrations.
func OpenReadOnly(ctx context.Context, dataDir string) (*Store, error) {
	dsn := databaseURI(dataDir) + readOnlyPragmas

	writeDB, err := sql.Open("ao-sqlite", dsn)
	if err != nil {
		return nil, errors.Errorf("open sqlite read-only writer: %w", err)
	}
	writeDB.SetMaxOpenConns(1)
	writeDB.SetMaxIdleConns(1)
	if err := writeDB.PingContext(ctx); err != nil {
		_ = writeDB.Close()
		return nil, errors.Errorf("open sqlite read-only writer: %w", err)
	}

	readDB, err := sql.Open("ao-sqlite", dsn)
	if err != nil {
		_ = writeDB.Close()
		return nil, errors.Errorf("open sqlite read-only reader: %w", err)
	}
	readDB.SetMaxOpenConns(maxReaders)
	readDB.SetMaxIdleConns(maxReaders)
	if err := readDB.PingContext(ctx); err != nil {
		_ = readDB.Close()
		_ = writeDB.Close()
		return nil, errors.Errorf("open sqlite read-only reader: %w", err)
	}

	return sqlitestore.NewStore(writeDB, readDB), nil
}

// gooseMu serialises calls into goose. goose v3 keeps its baseFS / logger /
// dialect as package-level globals (goose.SetBaseFS, goose.SetLogger,
// goose.SetDialect), so two concurrent Open() calls — uncommon in production
// but normal in -race test runs — race on those writes. The cost of holding the
// mutex is one process-startup migration; readers and writers afterwards never
// touch goose.
var gooseMu sync.Mutex

// cachedMigrationVersion holds the one-time computed expected migration version.
// The first call to expectedMigrationVersion populates it; subsequent calls
// return the cached value without re-scanning embedded files or touching goose
// globals.
var cachedMigrationVersion struct {
	sync.Once
	version int64
	err     error
}

// expectedMigrationVersion returns the highest version number among the
// embedded migration files. This is the version a fully-migrated database must
// have recorded as applied in goose_db_version.
//
// The result is computed once and cached for the lifetime of the process.
func expectedMigrationVersion() (int64, error) {
	cachedMigrationVersion.Do(func() {
		cachedMigrationVersion.err = computeExpectedMigrationVersion()
	})
	return cachedMigrationVersion.version, cachedMigrationVersion.err
}

func computeExpectedMigrationVersion() error {
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		return errors.Errorf("set goose dialect: %w", err)
	}
	migrations, err := goose.CollectMigrations("migrations", 0, goose.MaxVersion)
	if err != nil {
		return errors.Errorf("collect migrations: %w", err)
	}
	if len(migrations) == 0 {
		return errors.Errorf("no embedded migrations found")
	}
	cachedMigrationVersion.version = migrations[len(migrations)-1].Version
	return nil
}

// OpenPreMigrated opens an already-fully-migrated SQLite database under
// dataDir, skipping all migration and repair logic. It is intended for test
// helpers that clone a known-good template database and need to open the copy
// without paying the ~55 ms migration overhead on every clone.
//
// It verifies that the database's goose_db_version records the expected
// current migration version; if the database is stale or has never been
// migrated, it returns an error so the caller can fall back to the production
// Open path rather than silently using an incompatible schema.
//
// Migration tests and any code that needs the production startup path must
// continue to call Open, not this function.
func OpenPreMigrated(dataDir string) (*Store, error) {
	want, err := expectedMigrationVersion()
	if err != nil {
		return nil, errors.Errorf("determine expected migration version: %w", err)
	}

	dsn := databaseURI(dataDir) + pragmas

	writeDB, err := sql.Open("ao-sqlite", dsn)
	if err != nil {
		return nil, errors.Errorf("open sqlite writer: %w", err)
	}
	writeDB.SetMaxOpenConns(1)
	writeDB.SetMaxIdleConns(1)

	var got int64
	if err := writeDB.QueryRow(
		`SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version WHERE is_applied = 1`,
	).Scan(&got); err != nil {
		_ = writeDB.Close()
		return nil, errors.Errorf("read applied migration version: %w", err)
	}
	if got != want {
		_ = writeDB.Close()
		return nil, errors.Errorf(
			"database schema version mismatch: database has version %d but binary expects %d; "+
				"the template is stale — rebuild it with a full sqlite.Open call",
			got, want,
		)
	}

	store, err := withSearchIndex(dataDir, dsn, writeDB)
	if err != nil {
		_ = writeDB.Close()
		return nil, err
	}
	return store, nil
}

// refuseNewerSchema fails with ErrSchemaNewer when the goose ledger records a
// migration above the highest one this build embeds. goose.Up returns nil for
// such a database, so an older build would otherwise run silently against a
// schema it does not know (#4503). It only reads, and runs before migrate and
// the timestamp fence, so a refused database is left exactly as found.
//
// Only versions above the embedded head count. Real ledgers also hold versions
// at or below it that this build lacks: 22 (shipped, then reverted), 45, 46, 50
// and 51 (a foreign build recorded 40-51), 55-65 and 182-184 (renumbered branch
// migrations), and anything merged out of order. The repairs below and
// goose.WithAllowMissing already handle those, and refusing them would strand
// installs that start today. The cost: migration IDs are creation timestamps,
// so a newer build is detected only when its newest migration was created after
// this build's newest one. A migration created earlier but merged later goes
// undetected.
func refuseNewerSchema(db *sql.DB, dbPath string) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return errors.Errorf("inspect migration history: %w", err)
	}
	if gooseTable == 0 {
		return nil
	}
	head, err := expectedMigrationVersion()
	if err != nil {
		return errors.Errorf("determine expected migration version: %w", err)
	}
	// A version counts as applied when its latest ledger row says so, the same
	// rule the repairs below use.
	var applied int64
	if err := db.QueryRow(`
SELECT COALESCE(MAX(version_id), 0) FROM goose_db_version
WHERE is_applied = 1
  AND id IN (SELECT MAX(id) FROM goose_db_version GROUP BY version_id)`).Scan(&applied); err != nil {
		return errors.Errorf("read applied migration version: %w", err)
	}
	if applied <= head {
		return nil
	}
	return errors.Errorf(
		"%w: %s has migration %d applied, but this build only includes migrations up to %d. "+
			"A newer AO has already migrated this data directory: update AO, or point AO_DATA_DIR at a different directory. "+
			"Developers switching branches can set AO_ALLOW_NEWER_SCHEMA=1 to open it anyway",
		ErrSchemaNewer, dbPath, applied, head,
	)
}

func migrate(db *sql.DB) (err error) {
	gooseMu.Lock()
	defer gooseMu.Unlock()
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.SetDialect("sqlite3"); err != nil {
		return errors.Errorf("set goose dialect: %w", err)
	}
	migrations, err := goose.CollectMigrations("migrations", 0, goose.MaxVersion)
	if err != nil {
		return errors.Errorf("collect migrations: %w", err)
	}
	versions := make([]int64, len(migrations))
	for i, migration := range migrations {
		versions[i] = migration.Version
	}
	ctx := context.Background()
	triggers, err := prepareTimestampSchemaMigration(ctx, db, versions)
	if err != nil {
		return errors.Errorf("prepare timestamp tracking for schema migrations: %w", err)
	}
	defer func() {
		if restoreErr := restoreTimestampProgressTriggers(ctx, db, triggers); restoreErr != nil {
			err = errors.Join(err, errors.Errorf("restore timestamp repair triggers: %w", restoreErr))
		}
	}()
	if err := repairRenumberedOrchestratorV2MigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered Orchestrator V2 migration history: %w", err)
	}
	if err := repairRenumberedAgentInstallJobsMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered agent-install-jobs migration history: %w", err)
	}
	if err := repairRenumberedProviderSwitchingMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered provider-switching migration history: %w", err)
	}
	if err := repairRenumberedChatMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered chat migration history: %w", err)
	}
	if err := repairRenumberedCueMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered cue migration history: %w", err)
	}
	if err := repairRenumberedTaskProvisioningMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered task-provisioning migration history: %w", err)
	}
	if err := repairRenumberedUsageCostMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered usage-cost migration history: %w", err)
	}
	if err := repairRenumberedUsageLimitMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered usage-limit migration history: %w", err)
	}
	if err := repairRenumberedComputerUseMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered computer-use migration history: %w", err)
	}
	if err := prepareCancelledConversationTurnsMigration(db); err != nil {
		return errors.Errorf("prepare cancelled conversation-turn migration: %w", err)
	}
	if err := repairRenumberedCodexProfileMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered Codex profile migration history: %w", err)
	}
	if err := repairRenumberedAgentInventoryMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered agent-inventory migration history: %w", err)
	}
	if err := prepareUsageCostMigration(db); err != nil {
		return errors.Errorf("prepare usage cost migration: %w", err)
	}
	if err := prepareAutoInjectReviewMigration(db); err != nil {
		return errors.Errorf("prepare auto-inject-review migration: %w", err)
	}
	if err := preparePRCommentReviewIDMigration(db); err != nil {
		return errors.Errorf("prepare PR comment review-id migration: %w", err)
	}
	if err := repairRenumberedPRReviewPartialMigrationHistory(db); err != nil {
		return errors.Errorf("repair renumbered PR review-partial migration history: %w", err)
	}
	if err := repairBurnedAutomationsMigrationHistory(db); err != nil {
		return errors.Errorf("repair burned automations migration history: %w", err)
	}
	if err := prepareBurnedSchemaRepairs(db); err != nil {
		return errors.Errorf("prepare burned schema repairs: %w", err)
	}
	if err := prepareReviewPerHarnessMigration(db); err != nil {
		return errors.Errorf("prepare review per-harness migration: %w", err)
	}
	if err := prepareBrowserVerifierMigration(db); err != nil {
		return errors.Errorf("prepare browser verifier migration: %w", err)
	}
	if err := prepareQueuedTurnPromotionMigration(db); err != nil {
		return errors.Errorf("prepare queued-turn promotion migration: %w", err)
	}
	if err := prepareSessionReviewerAgentConfigMigration(db); err != nil {
		return errors.Errorf("prepare session reviewer agent-config migration: %w", err)
	}
	// Builds can advance a database past a migration that is added or
	// renumbered later (notably across fast-moving Nightly releases). Apply
	// those embedded migrations instead of permanently wedging daemon startup
	// on goose's out-of-order-history guard.
	if err := goose.Up(db, "migrations", goose.WithAllowMissing()); err != nil {
		return errors.Errorf("run migrations: %w", err)
	}
	return reconcileSchema(db)
}

const (
	computerUseBranchMigrationVersion int64 = 20261021135126673
	computerUseMigrationVersion       int64 = 20261023123504180
)

// repairRenumberedComputerUseMigrationHistory keeps development databases that
// ran this branch before its app_settings.computer_use migration moved from
// 20261021135126673 to 20261023123504180, after main's migrations. Such a
// database has the column and a receipt under the old number; the receipt
// moves to the new number so goose does not add the column twice.
func repairRenumberedComputerUseMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}
	var column int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('app_settings') WHERE name = 'computer_use'`).Scan(&column); err != nil {
		return err
	}
	if column == 0 {
		return nil
	}
	_, err := db.Exec(`UPDATE goose_db_version SET version_id = ?
WHERE version_id = ? AND NOT EXISTS (SELECT 1 FROM goose_db_version WHERE version_id = ?)`,
		computerUseMigrationVersion, computerUseBranchMigrationVersion, computerUseMigrationVersion)
	return err
}

const (
	usageLimitMigrationVersion      int64 = 20261019220421171
	usageLimitResetMigrationVersion int64 = 20261019220421514
)

// Adopt identifiable quota previews without skipping main's unrelated 0213/0214.
// Foreign 0201 receipts remain intact; collided quota receipts move with their schema.
// orchestratorV2RenumberedMigrations maps the versions the Orchestrator V2
// migrations had on their branch, before they were renumbered after main's,
// to the versions they ship as. Only that branch ever used the old ones.
var orchestratorV2RenumberedMigrations = []struct{ old, current int64 }{
	{20261208144840232, 20261214200000000}, // project_repos_columns, first number
	{20261208214058723, 20261214200000000}, // project_repos_columns, second number
	{20261212114600000, 20261214200100000}, // orchestrator_identity_columns
}

// repairRenumberedOrchestratorV2MigrationHistory moves a branch build's
// receipts for the Orchestrator V2 migrations to the versions they ship as.
// Their columns are already there, so applying them again would fail with a
// duplicate column; a receipt already at the shipped version wins.
func repairRenumberedOrchestratorV2MigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, m := range orchestratorV2RenumberedMigrations {
		var oldApplied, currentApplied int
		if err := tx.QueryRow(`
SELECT COALESCE((SELECT is_applied FROM goose_db_version WHERE version_id = ? ORDER BY id DESC LIMIT 1), 0),
       COALESCE((SELECT is_applied FROM goose_db_version WHERE version_id = ? ORDER BY id DESC LIMIT 1), 0)`,
			m.old, m.current).Scan(&oldApplied, &currentApplied); err != nil {
			return err
		}
		switch {
		case oldApplied != 1:
			continue
		case currentApplied == 1:
			if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id = ?`, m.old); err != nil {
				return err
			}
		default:
			if _, err := tx.Exec(`UPDATE goose_db_version SET version_id = ? WHERE version_id = ?`, m.current, m.old); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}

func repairRenumberedUsageLimitMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}
	var legacyApplied, previewApplied, canonicalApplied int
	if err := db.QueryRow(`
SELECT COALESCE((SELECT is_applied FROM goose_db_version WHERE version_id = 201 ORDER BY id DESC LIMIT 1), 0),
       COALESCE((SELECT is_applied FROM goose_db_version WHERE version_id = 213 ORDER BY id DESC LIMIT 1), 0),
       COALESCE((SELECT is_applied FROM goose_db_version WHERE version_id = ? ORDER BY id DESC LIMIT 1), 0)`,
		usageLimitMigrationVersion).Scan(&legacyApplied, &previewApplied, &canonicalApplied); err != nil {
		return err
	}
	if legacyApplied != 1 && previewApplied != 1 {
		return nil
	}
	var quotaShape int
	if err := db.QueryRow(`
SELECT (SELECT COUNT(*) FROM pragma_table_info('conversation_turns')
        WHERE (name = 'usage_limit_resets_at' AND upper(type) = 'TIMESTAMP' AND "notnull" = 0)
           OR (name = 'usage_limit_auto_resume' AND upper(type) = 'INTEGER' AND "notnull" = 1 AND dflt_value = '0')
           OR (name = 'usage_limit_resume_error' AND upper(type) = 'TEXT' AND "notnull" = 1 AND dflt_value = quote('')))
     + (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index'
        AND name = 'conversation_turns_auto_resume' AND tbl_name = 'conversation_turns'
        AND instr(sql, 'usage_limit_resets_at') > 0 AND instr(sql, 'usage_limit_auto_resume = 1') > 0)
     + (SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'
        AND name = 'conversation_turns_auto_resume_cdc_update' AND tbl_name = 'conversation_turns'
        AND instr(sql, 'usage_limit_auto_resume') > 0 AND instr(sql, 'usage_limit_resume_error') > 0
        AND instr(sql, 'INSERT INTO change_log') > 0)`).Scan(&quotaShape); err != nil {
		return err
	}
	if quotaShape != 5 {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	// A quota-shaped preview with no stale-binary columns owns the old 0213
	// receipt. Relocate it so Goose can apply main's shipped 0213 normally.
	moved, err := tx.Exec(`UPDATE goose_db_version SET version_id = ? WHERE version_id = 213
AND NOT EXISTS (SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'stale_binary_since')`, usageLimitMigrationVersion)
	if err != nil {
		return err
	}
	n, err := moved.RowsAffected()
	if err != nil {
		return err
	}
	if canonicalApplied != 1 && n == 0 {
		if _, err := tx.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)`, usageLimitMigrationVersion); err != nil {
			return err
		}
	}
	// The deadline CDC body identifies quota's old 0214; main's receipt is
	// retained when its version-refresh column is present.
	if _, err := tx.Exec(`UPDATE goose_db_version SET version_id = ? WHERE version_id = 214
AND NOT EXISTS (SELECT 1 FROM pragma_table_info('app_settings') WHERE name = 'version_refresh')
AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger'
 AND name = 'conversation_turns_auto_resume_cdc_update'
 AND instr(sql, 'OLD.usage_limit_resets_at IS NOT NEW.usage_limit_resets_at') > 0)`, usageLimitResetMigrationVersion); err != nil {
		return err
	}
	return tx.Commit()
}

// repairRenumberedCueMigrationHistory preserves preview Cue databases that
// recorded 0149, 0155, 0156, 0159, 0161, 0162, or 0163 for Cues before main
// assigned those versions to other features. Move only an identifiable Cue
// schema to 0168 before the upstream migration repairs inspect or reuse old
// entries. 0163 is now the fx harness migration, so a 0163 row is cues only
// when that harness is still absent.
func repairRenumberedCueMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`).Scan(&gooseTable); err != nil || gooseTable == 0 {
		return err
	}
	var cueColumns, reviewerColumn, provisionColumns, unrealHarness int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('cues') WHERE name IN ('id', 'project_id', 'name', 'description', 'type', 'command', 'prompt', 'created_at', 'updated_at')`).Scan(&cueColumns); err != nil {
		return err
	}
	if cueColumns != 9 {
		return nil
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('review') WHERE name = 'interface_mode'`).Scan(&reviewerColumn); err != nil {
		return err
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name IN ('provision_state', 'provision_error')`).Scan(&provisionColumns); err != nil {
		return err
	}
	if err := db.QueryRow(`SELECT instr(sql, 'unreal-agent') FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`).Scan(&unrealHarness); err != nil {
		return err
	}
	var applied149, applied155, applied156, applied159, applied161, applied162, applied163, applied168, discussionCountColumn, fxHarness int
	for _, item := range []struct {
		version int
		result  *int
	}{{149, &applied149}, {155, &applied155}, {156, &applied156}, {159, &applied159}, {161, &applied161}, {162, &applied162}, {163, &applied163}, {168, &applied168}} {
		if err := db.QueryRow(`SELECT COALESCE((SELECT is_applied FROM goose_db_version WHERE version_id = ? ORDER BY id DESC LIMIT 1), 0)`, item.version).Scan(item.result); err != nil {
			return err
		}
	}
	if applied168 != 0 {
		return nil
	}
	if err := db.QueryRow(`SELECT instr(sql, '''fx''') FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`).Scan(&fxHarness); err != nil {
		return err
	}
	if applied163 != 0 && fxHarness != 0 {
		return nil
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('pr') WHERE name = 'discussion_comment_count'`).Scan(&discussionCountColumn); err != nil {
		return err
	}
	oldVersion := 0
	switch {
	case applied163 != 0 && fxHarness == 0:
		oldVersion = 163
	case applied159 != 0 && discussionCountColumn == 0:
		oldVersion = 159
	case applied156 != 0 && provisionColumns != 2:
		oldVersion = 156
	case applied155 != 0 && unrealHarness == 0 && provisionColumns != 2:
		oldVersion = 155
	case applied149 != 0 && reviewerColumn == 0 && provisionColumns != 2:
		oldVersion = 149
	case applied162 != 0:
		oldVersion = 162
	case applied161 != 0:
		oldVersion = 161
	}
	if oldVersion == 0 {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (168, 1)`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id = ?`, oldVersion); err != nil {
		return err
	}
	return tx.Commit()
}

// repairRenumberedTaskProvisioningMigrationHistory preserves development
// databases that applied this branch's migrations at 0149/0150, 0150/0151,
// or 0155/0156/0157. Main owns those numbers now; map the physical schema to
// 0156/0157/0158 before Goose replays the missing main migrations.
func repairRenumberedTaskProvisioningMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var provisionColumns, taskPreparationColumn, creationSHAColumn, reviewerColumn, catalogColumn, unrealHarness int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name IN ('provision_state', 'provision_error')`,
	).Scan(&provisionColumns); err != nil {
		return err
	}
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'is_task_preparation'`,
	).Scan(&taskPreparationColumn); err != nil {
		return err
	}
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('session_worktrees') WHERE name = 'creation_sha'`,
	).Scan(&creationSHAColumn); err != nil {
		return err
	}
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('review') WHERE name = 'interface_mode'`,
	).Scan(&reviewerColumn); err != nil {
		return err
	}
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('agent_model_catalog') WHERE name = 'metadata_json'`,
	).Scan(&catalogColumn); err != nil {
		return err
	}
	if provisionColumns != 2 && taskPreparationColumn == 0 {
		return nil
	}
	if err := db.QueryRow(
		`SELECT instr(sql, 'unreal-agent') FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`,
	).Scan(&unrealHarness); err != nil {
		return err
	}

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	applied := func(version int64) (bool, error) {
		var applied int
		if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = ? ORDER BY id DESC LIMIT 1
), 0)`, version).Scan(&applied); err != nil {
			return false, err
		}
		return applied == 1, nil
	}
	mapVersion := func(legacyVersion, canonicalVersion int64) (bool, error) {
		legacyApplied, err := applied(legacyVersion)
		if err != nil || !legacyApplied {
			return false, err
		}
		if _, err := tx.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)`, canonicalVersion); err != nil {
			return false, err
		}
		if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id = ?`, legacyVersion); err != nil {
			return false, err
		}
		return true, nil
	}
	oldProvision155, err := applied(155)
	if err != nil {
		return err
	}
	if oldProvision155 && provisionColumns == 2 && unrealHarness == 0 {
		// This branch used 0155 before main shipped the Unreal Agent migration
		// at that number. Shift highest first so each applied marker survives.
		if creationSHAColumn != 0 {
			if _, err := mapVersion(157, 158); err != nil {
				return err
			}
		}
		if taskPreparationColumn != 0 {
			if _, err := mapVersion(156, 157); err != nil {
				return err
			}
		}
		if _, err := mapVersion(155, 156); err != nil {
			return err
		}
	}

	provisionMappedFrom150 := false
	canonicalProvisionApplied, err := applied(156)
	if err != nil {
		return err
	}
	if provisionColumns == 2 && !canonicalProvisionApplied {
		legacyVersion := int64(149)
		if reviewerColumn != 0 {
			// Once main's catalog column exists, 0150 belongs to main.
			if catalogColumn == 0 {
				legacyVersion = 150
			} else {
				legacyVersion = 0
			}
		}
		if legacyVersion != 0 {
			mapped, err := mapVersion(legacyVersion, 156)
			if err != nil {
				return err
			}
			provisionMappedFrom150 = mapped && legacyVersion == 150
		}
	}

	canonicalPreparationApplied, err := applied(157)
	if err != nil {
		return err
	}
	released150 := provisionMappedFrom150
	if taskPreparationColumn != 0 && !canonicalPreparationApplied {
		legacyVersion := int64(150)
		if catalogColumn != 0 || provisionMappedFrom150 {
			legacyVersion = 151
		}
		mapped, err := mapVersion(legacyVersion, 157)
		if err != nil {
			return err
		}
		released150 = released150 || mapped && legacyVersion == 150
	}
	if released150 && catalogColumn == 0 {
		// Main's 0151 may already have installed global catalog triggers. Drop
		// them before replaying 0150, then replay 0151 to restore global CDC.
		if _, err := tx.Exec(`DROP TRIGGER IF EXISTS agent_model_catalog_cdc_insert`); err != nil {
			return err
		}
		if _, err := tx.Exec(`DROP TRIGGER IF EXISTS agent_model_catalog_cdc_update`); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id = 151`); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// repairRenumberedAgentInstallJobsMigrationHistory preserves development
// databases opened while the harness-installer branch owned versions 0119 or
// 0120. Main later assigned those versions to idempotent data repairs, so move
// the exact installer-table shape to its canonical 0123 ledger entry and let
// Goose replay the real 0119 and 0120 migrations.
func repairRenumberedAgentInstallJobsMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var installJobShape int
	if err := db.QueryRow(`
SELECT COUNT(*) FROM pragma_table_info('agent_install_jobs')
WHERE name IN (
    'target', 'status', 'method', 'command', 'expected_destination',
    'output', 'error', 'started_at', 'finished_at', 'updated_at'
)`).Scan(&installJobShape); err != nil {
		return err
	}
	if installJobShape != 10 {
		return nil
	}

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var canonicalApplied int
	if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 123 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&canonicalApplied); err != nil {
		return err
	}
	if canonicalApplied != 0 {
		return tx.Commit()
	}
	if _, err := tx.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (123, 1)`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id IN (119, 120)`); err != nil {
		return err
	}
	return tx.Commit()
}

// prepareCancelledConversationTurnsMigration repairs the staging table left
// by an interrupted 0118 table rebuild. The migration runs without a wrapping
// transaction because it temporarily disables foreign keys, so a process exit
// can leave conversation_turns_next behind and make every retry fail at CREATE
// TABLE. When the source table remains it is still authoritative and the stale
// copy is discarded. If the interruption happened after the source was
// dropped, promote the staging table back to the source name and let 0118
// perform the complete rebuild again.
func prepareCancelledConversationTurnsMigration(db *sql.DB) error {
	var sourceTable, stagingTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'conversation_turns'`,
	).Scan(&sourceTable); err != nil {
		return err
	}
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'conversation_turns_next'`,
	).Scan(&stagingTable); err != nil {
		return err
	}
	if stagingTable == 0 {
		return nil
	}

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if sourceTable != 0 {
		if _, err := tx.Exec(`DROP TABLE conversation_turns_next`); err != nil {
			return err
		}
	} else {
		if _, err := tx.Exec(`ALTER TABLE conversation_turns_next RENAME TO conversation_turns`); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// prepareUsageCostMigration releases a falsely-applied usage migration before
// 0101 adds columns to its tables. Some field profiles recorded versions
// 44-53 from a foreign build without ever creating the real 0052 usage schema.
func prepareUsageCostMigration(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil || gooseTable == 0 {
		return err
	}
	var usageTables int
	if err := db.QueryRow(`
SELECT COUNT(*) FROM sqlite_master
WHERE type = 'table' AND name IN ('usage_bindings', 'usage_sources', 'model_usage_events')`).Scan(&usageTables); err != nil {
		return err
	}
	if usageTables == 3 {
		return nil
	}
	_, err := db.Exec(`DELETE FROM goose_db_version WHERE version_id = 52`)
	return err
}

// prepareAutoInjectReviewMigration preserves development databases whose
// physical review-injection schema exists without the corresponding goose
// ledger entry. Without this repair, goose replays 0084 and startup stops on
// the first duplicate column. Fresh schemas still run the migration normally;
// only the complete four-table shape is accepted as already applied.
func prepareAutoInjectReviewMigration(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var applied int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 84 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied); err != nil {
		return err
	}
	if applied != 0 {
		return nil
	}

	for _, table := range []string{"sessions", "review_run", "pr_reviews", "pr_comment"} {
		var present int
		if err := db.QueryRow(
			`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = 'auto_inject_review'`, table,
		).Scan(&present); err != nil {
			return err
		}
		if present == 0 {
			return nil
		}
	}

	_, err := db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (84, 1)`)
	return err
}

// preparePRCommentReviewIDMigration preserves development databases that
// acquired pr_comment.review_id while this migration was being renumbered but
// do not have its canonical 0106 ledger entry. Recording the physically present
// effect prevents goose from replaying the ALTER TABLE over the existing column.
func preparePRCommentReviewIDMigration(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var applied, reviewIDColumn int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 106 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied); err != nil {
		return err
	}
	if applied != 0 {
		return nil
	}
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('pr_comment') WHERE name = 'review_id'`,
	).Scan(&reviewIDColumn); err != nil {
		return err
	}
	if reviewIDColumn == 0 {
		return nil
	}
	_, err := db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (106, 1)`)
	return err
}

// prepareBrowserVerifierMigration preserves development databases that ran an
// earlier version of this branch where the verifier was mistakenly added to
// shipped migration 0048. The restored 0048 no longer owns the column, so mark
// the new 0081 migration applied when its exact schema effect already exists;
// otherwise goose applies 0081 normally.
func prepareBrowserVerifierMigration(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}
	var applied int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 81 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied); err != nil {
		return err
	}
	if applied != 0 {
		return nil
	}
	var verifierColumn int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'browser_capability_verifier'`,
	).Scan(&verifierColumn); err != nil {
		return err
	}
	if verifierColumn == 0 {
		return nil
	}
	_, err := db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (81, 1)`)
	return err
}

// prepareQueuedTurnPromotionMigration preserves development databases that ran
// the promotion migration while it still used version 86 or 88. Upstream now
// owns both numbers, so record the promotion schema as version 89. If version 88
// came from the old promotion migration, remove that ledger entry so goose can
// apply upstream's auto-inject-CI migration at its canonical version.
// prepareSessionReviewerAgentConfigMigration preserves databases that
// already have sessions.reviewer_agent_config from an in-flight local run but
// do not yet record the canonical 0118 migration version. Recording that
// physically present effect prevents goose from replaying the ALTER TABLE over
// the existing column on the next startup.
func prepareSessionReviewerAgentConfigMigration(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var applied, reviewerConfigColumn int
	if err := db.QueryRow(`
SELECT
    COALESCE((
        SELECT is_applied FROM goose_db_version
        WHERE version_id = 118 ORDER BY id DESC LIMIT 1
    ), 0),
    (SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'reviewer_agent_config')
`).Scan(&applied, &reviewerConfigColumn); err != nil {
		return err
	}
	if applied != 0 || reviewerConfigColumn == 0 {
		return nil
	}

	_, err := db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (118, 1)`)
	return err
}

func prepareQueuedTurnPromotionMigration(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var gooseTable int
	if err := tx.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return tx.Commit()
	}

	var promotionColumns int
	if err := tx.QueryRow(`
SELECT COUNT(*) FROM pragma_table_info('conversation_turns')
WHERE name IN ('promotion_started_at', 'promoted_to_turn_id')`).Scan(&promotionColumns); err != nil {
		return err
	}
	if promotionColumns != 2 {
		return tx.Commit()
	}

	var applied89 int
	if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 89 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied89); err != nil {
		return err
	}
	if applied89 == 0 {
		if _, err := tx.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (89, 1)`); err != nil {
			return err
		}
	}

	var applied88, autoInjectCIColumns int
	if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 88 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied88); err != nil {
		return err
	}
	if applied88 != 0 {
		if err := tx.QueryRow(`
SELECT (SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'auto_inject_ci')
     + (SELECT COUNT(*) FROM pragma_table_info('pr') WHERE name = 'auto_inject_ci')`).Scan(&autoInjectCIColumns); err != nil {
			return err
		}
		if autoInjectCIColumns == 0 {
			if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id = 88`); err != nil {
				return err
			}
		}
	}

	return tx.Commit()
}

func prepareBurnedSchemaRepairs(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}
	for _, rc := range schemaRepairs {
		var applied int
		if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = ? ORDER BY id DESC LIMIT 1
), 0)`, rc.version).Scan(&applied); err != nil {
			return err
		}
		if applied == 0 {
			continue
		}
		var tableCount int
		if err := db.QueryRow(
			`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?`, rc.table,
		).Scan(&tableCount); err != nil {
			return err
		}
		if tableCount == 0 {
			continue
		}
		var columnCount int
		if err := db.QueryRow(
			`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, rc.table, rc.column,
		).Scan(&columnCount); err != nil {
			return err
		}
		if columnCount > 0 {
			continue
		}
		if _, err := db.Exec(rc.addDDL); err != nil {
			return err
		}
		for _, stmt := range rc.postAdd {
			if _, err := db.Exec(stmt); err != nil {
				return err
			}
		}
	}
	return nil
}

// prepareReviewPerHarnessMigration makes the fresh 0080 rebuild executable on
// field databases that already recorded 0048/0049 as applied without actually
// running their SQL. Once 0080 has applied, it still repairs the physical review
// table if it is missing columns or constraints expected by current queries, but
// does not recreate review_session after the rebuild drops it.
func prepareReviewPerHarnessMigration(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var gooseTable int
	if err := tx.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return tx.Commit()
	}
	var applied80 int
	if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 80 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied80); err != nil {
		return err
	}
	var applied48 int
	if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 48 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied48); err != nil {
		return err
	}
	if applied48 == 0 {
		return tx.Commit()
	}
	var reviewTable int
	if err := tx.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'review'`,
	).Scan(&reviewTable); err != nil {
		return err
	}
	if reviewTable == 0 {
		return tx.Commit()
	}
	var agentSessionColumn int
	if err := tx.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('review') WHERE name = 'agent_session_id'`,
	).Scan(&agentSessionColumn); err != nil {
		return err
	}
	if agentSessionColumn == 0 {
		if _, err := tx.Exec(`ALTER TABLE review ADD COLUMN agent_session_id TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	if applied80 != 0 {
		if err := tx.Commit(); err != nil {
			return err
		}
		return repairReviewPerHarnessShape(db)
	}
	var reviewSessionTable int
	if err := tx.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'review_session'`,
	).Scan(&reviewSessionTable); err != nil {
		return err
	}
	if reviewSessionTable == 0 {
		if _, err := tx.Exec(`
CREATE TABLE review_session (
    session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    project_id         TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    harness            TEXT NOT NULL,
    reviewer_handle_id TEXT NOT NULL DEFAULT '',
    agent_session_id   TEXT NOT NULL DEFAULT '',
    created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id, harness)
)`); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func repairReviewPerHarnessShape(db *sql.DB) error {
	ok, err := reviewHasSessionHarnessUnique(db)
	if err != nil || ok {
		return err
	}
	if _, err := db.Exec(`PRAGMA foreign_keys=OFF`); err != nil {
		return err
	}
	defer func() { _, _ = db.Exec(`PRAGMA foreign_keys=ON`) }()

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(`
CREATE TABLE review_repair (
    id                 TEXT PRIMARY KEY,
    session_id         TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    project_id         TEXT NOT NULL REFERENCES projects (id),
    harness            TEXT NOT NULL,
    pr_url             TEXT NOT NULL DEFAULT '',
    reviewer_handle_id TEXT NOT NULL DEFAULT '',
    agent_session_id   TEXT NOT NULL DEFAULT '',
    created_at         TIMESTAMP NOT NULL,
    updated_at         TIMESTAMP NOT NULL,
    UNIQUE(session_id, harness)
)`); err != nil {
		return err
	}
	if _, err := tx.Exec(`
INSERT INTO review_repair (
    id, session_id, project_id, harness, pr_url, reviewer_handle_id,
    agent_session_id, created_at, updated_at
)
SELECT
    id, session_id, project_id, harness, pr_url, reviewer_handle_id,
    agent_session_id, created_at, updated_at
FROM review`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DROP TABLE review`); err != nil {
		return err
	}
	if _, err := tx.Exec(`ALTER TABLE review_repair RENAME TO review`); err != nil {
		return err
	}
	return tx.Commit()
}

func reviewHasSessionHarnessUnique(db *sql.DB) (bool, error) {
	rows, err := db.Query(`PRAGMA index_list('review')`)
	if err != nil {
		return false, err
	}
	defer func() { _ = rows.Close() }()
	uniqueIndexes := []string{}
	for rows.Next() {
		var seq int
		var name, origin string
		var unique, partial int
		if err := rows.Scan(&seq, &name, &unique, &origin, &partial); err != nil {
			return false, err
		}
		if unique == 0 {
			continue
		}
		uniqueIndexes = append(uniqueIndexes, name)
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	for _, name := range uniqueIndexes {
		if indexColumnsMatch(db, name, []string{"session_id", "harness"}) {
			return true, nil
		}
	}
	return false, nil
}

func indexColumnsMatch(db *sql.DB, indexName string, want []string) bool {
	rows, err := db.Query(`PRAGMA index_info(` + quoteSQLiteIdent(indexName) + `)`)
	if err != nil {
		return false
	}
	defer func() { _ = rows.Close() }()
	got := make([]string, 0, len(want))
	for rows.Next() {
		var seqno, cid int
		var name string
		if err := rows.Scan(&seqno, &cid, &name); err != nil {
			return false
		}
		got = append(got, name)
	}
	if rows.Err() != nil || len(got) != len(want) {
		return false
	}
	for i := range want {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

func quoteSQLiteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

// providerSwitchingVersion is the provider switching migration's version.
const providerSwitchingVersion = 20261020131539535

// repairRenumberedProviderSwitchingMigrationHistory moves a database that ran
// provider switching under an earlier number in this branch's preview builds
// to its version. It would otherwise apply the migration again,
// and those numbers are left for main. The migration's table tells this
// branch's entry apart from another migration that took the number.
func repairRenumberedProviderSwitchingMigrationHistory(db *sql.DB) error {
	var gooseTable, turnsTable, applied int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`).Scan(&gooseTable); err != nil || gooseTable == 0 {
		return err
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'session_terminal_turns'`).Scan(&turnsTable); err != nil || turnsTable == 0 {
		return err
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM goose_db_version WHERE version_id = ? AND is_applied = 1`, providerSwitchingVersion).Scan(&applied); err != nil || applied != 0 {
		return err
	}
	// Earlier builds also used 0196, 0199 and 0200, which main has since
	// taken. Those count as this migration's only while main's own schema for
	// that number is absent; goose then applies main's file, as it is missing.
	for _, old := range []struct {
		version int64
		mainHas string
	}{
		{version: 201}, {version: 216},
		{196, `SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'session_artifact_versions'`},
		{199, `SELECT COUNT(*) FROM pragma_table_info('conversation_messages') WHERE name = 'continuation'`},
		{200, `SELECT COUNT(*) FROM pragma_table_info('session_artifact_versions') WHERE name = 'source'`},
	} {
		if old.mainHas != "" {
			var present int
			if err := db.QueryRow(old.mainHas).Scan(&present); err != nil {
				return err
			}
			if present != 0 {
				continue
			}
		}
		res, err := db.Exec(`UPDATE goose_db_version SET version_id = ? WHERE version_id = ? AND is_applied = 1`, providerSwitchingVersion, old.version)
		if err != nil {
			return err
		}
		if moved, err := res.RowsAffected(); err != nil || moved > 0 {
			return err
		}
	}
	return nil
}

// repairRenumberedChatMigrationHistory preserves databases opened by this
// feature branch before its Chat migrations moved from 0052-0065 to 0066-0079.
// The files are byte-for-byte identical after the rename, so recording the new
// numbers is safer than replaying their ALTER/CREATE statements over an already
// upgraded schema. Version 0052 now belongs to model usage on main; if that
// physical schema is absent, release the burned ledger entry so goose can apply
// the real 0052 migration below.
func repairRenumberedChatMigrationHistory(db *sql.DB) error {
	// Probe on a read-only query first. A fresh database (the common import
	// path and the cli import test) has no goose_db_version table yet, so there
	// is nothing to repair; entering a write transaction would needlessly
	// create WAL/SHM files and is the exact I/O surface that surfaced as a
	// transient SQLITE_IOERR_WRITE on macOS CI runners.
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var chatColumn, conversationsTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'session_mode'`,
	).Scan(&chatColumn); err != nil {
		return err
	}
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'conversations'`,
	).Scan(&conversationsTable); err != nil {
		return err
	}
	if chatColumn == 0 || conversationsTable == 0 {
		return nil
	}

	// Only enter a write transaction when there is actual repair work to do.
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	// Earlier dev builds used 0179-0181 for hibernation. Move that physical
	// schema to 0190 so main's sender metadata, startup steps, and artifacts apply.
	if _, err := tx.Exec(`
UPDATE goose_db_version SET version_id = 190
WHERE is_applied = 1
  AND EXISTS (SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'hibernated_at')
  AND ((version_id = 179 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('conversation_messages') WHERE name = 'sender_session_id'))
    OR (version_id = 180 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'provision_steps'))
    OR (version_id = 181 AND NOT EXISTS (SELECT 1 FROM pragma_table_info('sessions') WHERE name IN ('artifact_dir', 'startup_cue_json'))))
  AND NOT EXISTS (SELECT 1 FROM goose_db_version WHERE version_id = 190)`); err != nil {
		return err
	}

	legacyApplied := false
	for oldVersion := int64(52); oldVersion <= 65; oldVersion++ {
		var applied int
		if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = ? ORDER BY id DESC LIMIT 1
), 0)`, oldVersion).Scan(&applied); err != nil {
			return err
		}
		if applied == 0 {
			continue
		}
		legacyApplied = true
		newVersion := oldVersion + 14
		var alreadyMapped int
		if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = ? ORDER BY id DESC LIMIT 1
), 0)`, newVersion).Scan(&alreadyMapped); err != nil {
			return err
		}
		if alreadyMapped == 0 {
			if _, err := tx.Exec(
				`INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)`,
				newVersion,
			); err != nil {
				return err
			}
		}
	}
	if !legacyApplied {
		return tx.Commit()
	}

	var modelUsageTable int
	if err := tx.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'model_usage_events'`,
	).Scan(&modelUsageTable); err != nil {
		return err
	}
	if modelUsageTable == 0 {
		if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id = 52`); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// repairRenumberedUsageCostMigrationHistory preserves development databases
// opened while this feature's migrations occupied 0109-0112 and, later,
// 0110-0113. Main now owns 0109-0112, while the same usage migrations live at
// 0113-0116. Record each physically present usage effect at its canonical
// number, then release only the collided main numbers whose physical effects
// are absent.
func repairRenumberedUsageCostMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	// provider_hint and the durable event pricing columns arrived together in
	// the first usage-cost migration. Requiring the complete retained shape
	// avoids rewriting unrelated migration history on databases without it.
	var costShape int
	if err := db.QueryRow(`
SELECT (SELECT COUNT(*) FROM pragma_table_info('usage_bindings') WHERE name = 'provider_hint')
     + (SELECT COUNT(*) FROM pragma_table_info('model_usage_events') WHERE name = 'billing_provider_id')
     + (SELECT COUNT(*) FROM pragma_table_info('model_usage_events') WHERE name = 'estimated_cost_nanos')
     + (SELECT COUNT(*) FROM pragma_table_info('model_usage_events') WHERE name = 'pricing_version')`).Scan(&costShape); err != nil {
		return err
	}
	if costShape != 4 {
		return nil
	}

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	markApplied := func(version int64) error {
		var applied int
		if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = ? ORDER BY id DESC LIMIT 1
), 0)`, version).Scan(&applied); err != nil {
			return err
		}
		if applied != 0 {
			return nil
		}
		_, err := tx.Exec(
			`INSERT INTO goose_db_version (version_id, is_applied) VALUES (?, 1)`,
			version,
		)
		return err
	}

	if err := markApplied(113); err != nil {
		return err
	}
	var canonicalIndex int
	if err := tx.QueryRow(`
SELECT COUNT(*) FROM sqlite_master
WHERE type = 'index' AND name = 'idx_model_usage_events_canonical_cost_candidates'`).Scan(&canonicalIndex); err != nil {
		return err
	}
	if canonicalIndex != 0 {
		if err := markApplied(114); err != nil {
			return err
		}
	}

	var measurementShape int
	if err := tx.QueryRow(`
SELECT COUNT(*) FROM pragma_table_info('model_usage_events')
WHERE name IN ('usage_measurement_kind', 'provider_usage_json')`).Scan(&measurementShape); err != nil {
		return err
	}
	if measurementShape == 2 {
		if err := markApplied(115); err != nil {
			return err
		}
	}

	var providerSource int
	if err := tx.QueryRow(`
SELECT COUNT(*) FROM pragma_table_info('model_usage_events')
WHERE name = 'billing_provider_source'`).Scan(&providerSource); err != nil {
		return err
	}
	if providerSource != 0 {
		if err := markApplied(116); err != nil {
			return err
		}
	}

	var latestPromptShape, branchShape, prTriggerShape, cloudShape int
	if err := tx.QueryRow(`
SELECT COUNT(*) FROM pragma_table_info('sessions')
WHERE name = 'latest_user_prompt_at'`).Scan(&latestPromptShape); err != nil {
		return err
	}
	if err := tx.QueryRow(`
SELECT COUNT(*) FROM pragma_table_info('conversation_branches')
WHERE name IN ('strategy', 'replay_cutoff_sequence', 'replay_truncated', 'provider_scope_id')`).Scan(&branchShape); err != nil {
		return err
	}
	if err := tx.QueryRow(`
SELECT COUNT(*) FROM sqlite_master
WHERE type = 'trigger' AND name = 'pr_cdc_update'
  AND instr(COALESCE(sql, ''), 'auto_inject_ci') > 0`).Scan(&prTriggerShape); err != nil {
		return err
	}
	if err := tx.QueryRow(`
SELECT COUNT(*) FROM pragma_table_info('app_settings')
WHERE name = 'cloud_offering'`).Scan(&cloudShape); err != nil {
		return err
	}
	for _, migration := range []struct {
		version int64
		present bool
	}{
		{version: 109, present: latestPromptShape != 0},
		{version: 110, present: branchShape == 4},
		{version: 111, present: prTriggerShape != 0},
		{version: 112, present: cloudShape != 0},
	} {
		if migration.present {
			continue
		}
		if _, err := tx.Exec(
			`DELETE FROM goose_db_version WHERE version_id = ?`, migration.version,
		); err != nil {
			return err
		}
	}

	return tx.Commit()
}

// repairRenumberedCodexProfileMigrationHistory preserves development
// databases opened before the stacked Codex-profile migrations were moved out
// of version numbers subsequently claimed by main. Early Phase 1 builds used
// 0117 to drop agent_inventory_cache; 0117 now enables Kimi usage. Release the
// collided ledger entry only when the canonical physical effect is absent so
// goose can apply the real migration. The drop remains safe at canonical 0122.
func repairRenumberedCodexProfileMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var applied117 int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 117 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied117); err != nil {
		return err
	}
	if applied117 == 0 {
		return nil
	}

	var kimiUsageShape int
	if err := db.QueryRow(`
SELECT (SELECT COUNT(*) FROM sqlite_master
        WHERE type = 'table' AND name = 'usage_bindings'
          AND instr(COALESCE(sql, ''), '''kimi''') > 0)
     + (SELECT COUNT(*) FROM sqlite_master
        WHERE type = 'table' AND name = 'usage_sources'
          AND instr(COALESCE(sql, ''), '''kimi_wire''') > 0)`).Scan(&kimiUsageShape); err != nil {
		return err
	}
	if kimiUsageShape == 2 {
		return nil
	}
	var openUsageShape int
	if err := db.QueryRow(`
SELECT (SELECT COUNT(*) FROM sqlite_master
        WHERE type = 'table' AND name = 'usage_bindings'
          AND instr(COALESCE(sql, ''), 'trim(harness)') > 0)
     + (SELECT COUNT(*) FROM sqlite_master
        WHERE type = 'table' AND name = 'usage_sources'
          AND instr(COALESCE(sql, ''), 'trim(kind)') > 0)`).Scan(&openUsageShape); err != nil {
		return err
	}
	if openUsageShape == 2 {
		return nil
	}

	_, err := db.Exec(`DELETE FROM goose_db_version WHERE version_id = 117`)
	return err
}

// repairRenumberedAgentInventoryMigrationHistory preserves development
// databases opened while this branch used 0119, 0120, or 0121 to drop
// agent_inventory_cache. Main now owns those versions for completed-plan
// finalization, activity timestamp normalization, and reviewer configuration;
// the identical cache drop lives at 0122. An absent cache table plus a collided
// ledger entry identifies the branch history: mark the physical drop at 0122,
// then release the newest collided version so goose can apply main's migration
// with WithAllowMissing.
func repairRenumberedAgentInventoryMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var applied119 int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 119 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied119); err != nil {
		return err
	}
	var applied120 int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 120 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied120); err != nil {
		return err
	}
	var applied121 int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 121 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied121); err != nil {
		return err
	}
	var applied122 int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 122 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied122); err != nil {
		return err
	}
	if applied122 != 0 || (applied119 == 0 && applied120 == 0 && applied121 == 0) {
		return nil
	}

	var inventoryTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'agent_inventory_cache'`,
	).Scan(&inventoryTable); err != nil {
		return err
	}
	if inventoryTable != 0 {
		return nil
	}

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (122, 1)`); err != nil {
		return err
	}
	collidedVersion := int64(119)
	if applied120 != 0 {
		collidedVersion = 120
	}
	if applied121 != 0 {
		collidedVersion = 121
	}
	if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id = ?`, collidedVersion); err != nil {
		return err
	}
	return tx.Commit()
}

// repairRenumberedPRReviewPartialMigrationHistory preserves databases opened by
// earlier revisions of this branch: the review_partial column first shipped as
// 0123, a number main later claimed for agent_install_jobs. On those databases
// goose would skip main's 0123 (its effects missing) and fail 0130 on the
// duplicate column. Remap the recorded history — review_partial physically
// present while agent_install_jobs is not identifies the branch build — and
// re-initialize certainty conservatively, matching the migration default: rows
// written before the completeness semantics landed carry no reliable signal, so
// they stay uncertain until the next successful full review fetch.
func repairRenumberedPRReviewPartialMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var reviewPartialColumn int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info('pr') WHERE name = 'review_partial'`,
	).Scan(&reviewPartialColumn); err != nil {
		return err
	}
	if reviewPartialColumn == 0 {
		return nil
	}

	// The branch's 0123 ran only on builds predating main's 0123-0129. If
	// agent_install_jobs exists, main's 0123 already ran and this database took
	// the migration through 0130 (or never saw the old numbering) — nothing to
	// remap.
	var agentInstallJobsTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'agent_install_jobs'`,
	).Scan(&agentInstallJobsTable); err != nil {
		return err
	}
	if agentInstallJobsTable != 0 {
		return nil
	}

	var applied123 int
	if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 123 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied123); err != nil {
		return err
	}
	if applied123 == 0 {
		return nil
	}

	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	// Release 123 so goose applies main's agent_install_jobs, and record 130 as
	// applied so goose does not replay the ALTER on the existing column.
	if _, err := tx.Exec(`DELETE FROM goose_db_version WHERE version_id = 123`); err != nil {
		return err
	}
	var applied130 int
	if err := tx.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = 130 ORDER BY id DESC LIMIT 1
), 0)`).Scan(&applied130); err != nil {
		return err
	}
	if applied130 == 0 {
		if _, err := tx.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (130, 1)`); err != nil {
			return err
		}
	}
	// The column predates the conservative default; re-initialize to uncertain
	// so pre-semantics rows cannot publish exact thread counts.
	if _, err := tx.Exec(`UPDATE pr SET review_partial = TRUE`); err != nil {
		return err
	}
	return tx.Commit()
}

// repairBurnedAutomationsMigrationHistory preserves development databases that
// applied automations at an earlier version, including 159, which now belongs
// to main's PR discussion migration. The physical schemas determine whether
// Goose should apply PR discussion at 159 and automations at canonical 161.
// An older automation build also used 156; release it only when the canonical
// session-provisioning columns are absent. Once 162 has dropped the PR
// discussion columns, their absence no longer says anything about 159.
func repairBurnedAutomationsMigrationHistory(db *sql.DB) error {
	var gooseTable int
	if err := db.QueryRow(
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'goose_db_version'`,
	).Scan(&gooseTable); err != nil {
		return err
	}
	if gooseTable == 0 {
		return nil
	}

	var automationsTable, automationRunID, provisionColumns, discussionColumn int
	if err := db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'automations'),
		(SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'automation_run_id'),
		(SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name IN ('provision_state', 'provision_error')),
		(SELECT COUNT(*) FROM pragma_table_info('pr') WHERE name = 'discussion_comment_count')`).Scan(
		&automationsTable, &automationRunID, &provisionColumns, &discussionColumn,
	); err != nil {
		return err
	}
	applied := func(version int64) (bool, error) {
		var value int
		if err := db.QueryRow(`
SELECT COALESCE((
    SELECT is_applied FROM goose_db_version
    WHERE version_id = ? ORDER BY id DESC LIMIT 1
), 0)`, version).Scan(&value); err != nil {
			return false, err
		}
		return value == 1, nil
	}
	applied159, err := applied(159)
	if err != nil {
		return err
	}
	applied161, err := applied(161)
	if err != nil {
		return err
	}
	applied156, err := applied(156)
	if err != nil {
		return err
	}
	applied162, err := applied(162)
	if err != nil {
		return err
	}
	if automationsTable > 0 && automationRunID > 0 {
		if applied156 && provisionColumns != 2 {
			if _, err := db.Exec(`DELETE FROM goose_db_version WHERE version_id = 156`); err != nil {
				return err
			}
		}
		if !applied161 {
			if _, err := db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (161, 1)`); err != nil {
				return err
			}
		}
	} else if applied161 {
		if _, err := db.Exec(`DELETE FROM goose_db_version WHERE version_id = 161`); err != nil {
			return err
		}
	}
	if applied162 {
		return nil
	}
	if discussionColumn > 0 && !applied159 {
		_, err = db.Exec(`INSERT INTO goose_db_version (version_id, is_applied) VALUES (159, 1)`)
		return err
	}
	if discussionColumn == 0 && applied159 {
		_, err = db.Exec(`DELETE FROM goose_db_version WHERE version_id = 159`)
		return err
	}
	return nil
}

// schemaRepairs lists the column-level effects of migrations that real
// installs are known to skip. Issue #3475/#3476: profiles exist whose
// goose_db_version already records versions 40 through 46 (written by a
// foreign build), so goose silently skips the real migrations carrying those
// numbers and the generated queries then fail with "no such column" — every
// session list 500s while /healthz stays green. A versioned repair migration
// cannot fix this class, because a burned version number is exactly what
// caused it; instead the physical schema is verified on every startup.
//
// Each entry keys on one column. postAdd statements replay the rest of the
// skipped migration's effects (backfills, index swaps) and run ONLY when the
// column was just added, so healthy databases — where those statements would
// clobber live data — are never touched.
//
// Any migration whose schema the generated queries depend on MUST add an entry
// here when a burned field profile can skip it, or the session list can regress
// to the 500s this exists to prevent.
var schemaRepairs = []struct {
	version int64
	table   string
	column  string
	addDDL  string
	postAdd []string
}{
	// 0040_add_session_diff_base.sql
	{version: 40, table: "sessions", column: "diff_base_sha",
		addDDL: `ALTER TABLE sessions ADD COLUMN diff_base_sha TEXT NOT NULL DEFAULT ''`},
	{version: 40, table: "sessions", column: "diff_base_ref",
		addDDL: `ALTER TABLE sessions ADD COLUMN diff_base_ref TEXT NOT NULL DEFAULT ''`},
	// 0041_notification_resolution.sql
	{version: 41, table: "notifications", column: "resolved_at",
		addDDL: `ALTER TABLE notifications ADD COLUMN resolved_at TIMESTAMP`,
		postAdd: []string{
			`UPDATE notifications SET resolved_at = created_at WHERE status = 'read'`,
			`DROP INDEX IF EXISTS idx_notifications_unread_dedupe`,
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_open_dedupe
    ON notifications(session_id, type, pr_url)
    WHERE status = 'unread' OR resolved_at IS NULL`,
			`CREATE INDEX IF NOT EXISTS idx_notifications_unresolved
    ON notifications(resolved_at, created_at DESC, id DESC)`,
		}},
	// 0042_review_run_unique_per_harness.sql
	{version: 42, table: "sessions", column: "reviewer_harness",
		addDDL: `ALTER TABLE sessions ADD COLUMN reviewer_harness TEXT NOT NULL DEFAULT ''`,
		postAdd: []string{
			`DROP INDEX IF EXISTS idx_review_run_session_pr_sha`,
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_review_run_session_pr_sha_harness
    ON review_run (session_id, pr_url, target_sha, harness)
    WHERE target_sha != ''
        AND status NOT IN ('failed', 'cancelled')
        AND (status = 'running' OR verdict NOT IN ('', 'changes_requested'))`,
		}},
	// 0043_add_session_pinned.sql. The trigger replay hangs off pinned_at, the
	// second of the two columns: it references both, and SQLite resolves a
	// trigger body at CREATE time, so it cannot run until both exist.
	{version: 43, table: "sessions", column: "is_pinned",
		addDDL: `ALTER TABLE sessions ADD COLUMN is_pinned BOOLEAN NOT NULL DEFAULT 0`},
	{version: 43, table: "sessions", column: "pinned_at",
		addDDL: `ALTER TABLE sessions ADD COLUMN pinned_at DATETIME`,
		postAdd: []string{
			`DROP TRIGGER IF EXISTS sessions_cdc_update`,
			`CREATE TRIGGER sessions_cdc_update
AFTER UPDATE ON sessions
WHEN OLD.activity_state <> NEW.activity_state
    OR OLD.is_terminated <> NEW.is_terminated
    OR (OLD.first_signal_at IS NULL AND NEW.first_signal_at IS NOT NULL)
    OR OLD.preview_url <> NEW.preview_url
    OR OLD.preview_revision <> NEW.preview_revision
    OR OLD.display_name <> NEW.display_name
    OR OLD.terminate_on_pr_merge <> NEW.terminate_on_pr_merge
    OR OLD.is_pinned <> NEW.is_pinned
    OR OLD.pinned_at <> NEW.pinned_at
    OR (OLD.pinned_at IS NULL AND NEW.pinned_at IS NOT NULL)
    OR (OLD.pinned_at IS NOT NULL AND NEW.pinned_at IS NULL)
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NEW.project_id, NEW.id, 'session_updated',
        json_object(
            'id', NEW.id,
            'activity', NEW.activity_state,
            'isTerminated', json(CASE WHEN NEW.is_terminated THEN 'true' ELSE 'false' END),
            'terminateOnPrMerge', json(CASE WHEN NEW.terminate_on_pr_merge THEN 'true' ELSE 'false' END),
            'previewUrl', NEW.preview_url,
            'previewRevision', NEW.preview_revision,
            'isPinned', json(CASE WHEN NEW.is_pinned THEN 'true' ELSE 'false' END)
        ),
        NEW.updated_at);
			END`,
		}},
	// 0081_browser_capability_verifier.sql. Keep the generated session queries
	// healthy even if a field database has already burned this migration number.
	{version: 81, table: "sessions", column: "browser_capability_verifier",
		addDDL: `ALTER TABLE sessions ADD COLUMN browser_capability_verifier TEXT NOT NULL DEFAULT ''`},
	// A pre-renumbered chat-mode branch created conversations before the
	// current_session_id controller binding existed, then later builds recorded
	// 0052 as applied. Generated chat queries require the column on startup.
	{version: 66, table: "conversations", column: "current_session_id",
		addDDL: `ALTER TABLE conversations ADD COLUMN current_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL`,
		postAdd: []string{
			`UPDATE conversations SET current_session_id = session_id WHERE current_session_id IS NULL AND session_id IS NOT NULL`,
			`CREATE INDEX IF NOT EXISTS idx_conversations_current_session ON conversations(current_session_id)
    WHERE current_session_id IS NOT NULL`,
		}},
	// Version 86 was briefly used by queued-turn promotion on a development
	// branch. Ensure those databases also receive upstream's version-86 effect.
	{version: 86, table: "workspace_repos", column: "default_branch",
		addDDL: `ALTER TABLE workspace_repos ADD COLUMN default_branch TEXT NOT NULL DEFAULT ''`},
	// These columns are referenced by every generated conversation turn/message
	// query, so verify their physical presence on every startup.
	{version: 89, table: "conversation_turns", column: "promotion_started_at",
		addDDL: `ALTER TABLE conversation_turns ADD COLUMN promotion_started_at TIMESTAMP`},
	{version: 89, table: "conversation_turns", column: "promoted_to_turn_id",
		addDDL: `ALTER TABLE conversation_turns ADD COLUMN promoted_to_turn_id TEXT REFERENCES conversation_turns(id) ON DELETE SET NULL`},
	// 0106_pr_comment_review_id.sql. Session projections join this column, so a
	// field database that recorded 0106 without its physical effect must be
	// repaired before the first list request.
	{version: 106, table: "pr_comment", column: "review_id",
		addDDL: `ALTER TABLE pr_comment ADD COLUMN review_id TEXT NOT NULL DEFAULT ''`},
	// 0108_conversation_retry_source.sql. Some stacked development builds
	// recorded 0108 without applying its physical schema; 0118 rebuilds this
	// table and must see the retry lineage column before goose reaches it.
	{version: 108, table: "conversation_turns", column: "retry_of_turn_id",
		addDDL: `ALTER TABLE conversation_turns ADD COLUMN retry_of_turn_id TEXT REFERENCES conversation_turns(id) ON DELETE RESTRICT`,
		postAdd: []string{
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_turns_retry_source
    ON conversation_turns(conversation_id, retry_of_turn_id)
    WHERE retry_of_turn_id IS NOT NULL`,
		}},
	// 0130_pr_review_partial.sql. Generated PR reads select this column, so a
	// field database that burned version 130 must not lose it. The default
	// matches the migration: unknown historical certainty stays partial.
	{version: 130, table: "pr", column: "review_partial",
		addDDL: `ALTER TABLE pr ADD COLUMN review_partial BOOLEAN NOT NULL DEFAULT TRUE`},
	// 0132_conversation_opencode_mode.sql. Generated conversation reads select
	// this column, so repair field databases that recorded 0132 without adding it.
	{version: 132, table: "conversations", column: "opencode_mode",
		addDDL: `ALTER TABLE conversations ADD COLUMN opencode_mode TEXT NOT NULL DEFAULT ''`},
	// Pre-merge Neovate builds used 0195 for their harness constraint. Main
	// owns 0195 for requested_output; recover its column when that number was
	// recorded by those builds without changing existing output values.
	{version: 195, table: "sessions", column: "requested_output",
		addDDL: `ALTER TABLE sessions ADD COLUMN requested_output TEXT NOT NULL DEFAULT ''`},
	// The Mastra development branch previously used 0213 for its harness
	// constraint. Preserve that ledger while restoring main's physical 0213
	// effects before later migrations and generated session reads execute.
	{version: 213, table: "sessions", column: "stale_binary_since",
		addDDL: `ALTER TABLE sessions ADD COLUMN stale_binary_since TIMESTAMP`},
	{version: 213, table: "sessions", column: "stale_binary_version",
		addDDL: `ALTER TABLE sessions ADD COLUMN stale_binary_version TEXT NOT NULL DEFAULT ''`},
	{version: 213, table: "sessions", column: "stale_binary_launch",
		addDDL: `ALTER TABLE sessions ADD COLUMN stale_binary_launch TEXT NOT NULL DEFAULT ''`},
	{version: 213, table: "sessions", column: "stale_binary_switch_failed_at",
		addDDL:  `ALTER TABLE sessions ADD COLUMN stale_binary_switch_failed_at TIMESTAMP`,
		postAdd: []string{staleBinaryCDCTrigger}},
	// 0199_conversation_message_continuation.sql. Fork builds recorded 199 for
	// another migration first, and generated message reads select this column.
	{version: 199, table: "conversation_messages", column: "continuation",
		addDDL: `ALTER TABLE conversation_messages ADD COLUMN continuation INTEGER NOT NULL DEFAULT 0 CHECK (continuation IN (0, 1))`},
}

// staleBinaryCDCTrigger is 0213's change_log trigger. Its columns are each
// added by their own statement, so a stop between the last ALTER and this
// trigger leaves every column present and the trigger missing; reconcileSchema
// therefore recreates it whenever all four columns exist.
const staleBinaryCDCTrigger = `CREATE TRIGGER IF NOT EXISTS sessions_stale_binary_cdc_update
AFTER UPDATE OF stale_binary_since, stale_binary_launch, stale_binary_switch_failed_at ON sessions
WHEN OLD.stale_binary_since IS NOT NEW.stale_binary_since
    OR OLD.stale_binary_launch IS NOT NEW.stale_binary_launch
    OR OLD.stale_binary_switch_failed_at IS NOT NEW.stale_binary_switch_failed_at
BEGIN
    INSERT INTO change_log (project_id, session_id, event_type, payload, created_at)
    VALUES (NEW.project_id, NEW.id, 'session_updated',
        json_object('id', NEW.id, 'conversationId',
            (SELECT id FROM conversations WHERE current_session_id = NEW.id LIMIT 1)),
        CURRENT_TIMESTAMP);
END`

// reconcileSchema verifies that the columns in schemaRepairs physically exist
// and replays the skipped migration's effects for any that are missing. It is
// idempotent: a healthy database (migrations applied normally, or one already
// repaired by hand or a previous startup) is left untouched. Failures surface
// as a specific, actionable startup error instead of an opaque INTERNAL_ERROR
// on the first session list.
func reconcileSchema(db *sql.DB) error {
	for _, rc := range schemaRepairs {
		var count int
		if err := db.QueryRow(
			`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, rc.table, rc.column,
		).Scan(&count); err != nil {
			return errors.Errorf("schema verification: inspect %s.%s: %w", rc.table, rc.column, err)
		}
		if count > 0 {
			continue
		}
		if _, err := db.Exec(rc.addDDL); err != nil {
			return errors.Errorf(
				"schema repair: %s.%s is missing (a burned goose version skipped the migration that adds it, see #3475) and could not be added: %w",
				rc.table, rc.column, err,
			)
		}
		for _, stmt := range rc.postAdd {
			if _, err := db.Exec(stmt); err != nil {
				return errors.Errorf("schema repair: replay skipped migration effects for %s.%s: %w", rc.table, rc.column, err)
			}
		}
	}
	var staleBinaryColumns int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name IN
		('stale_binary_since', 'stale_binary_version', 'stale_binary_launch', 'stale_binary_switch_failed_at')`).Scan(&staleBinaryColumns); err != nil {
		return errors.Errorf("schema verification: inspect stale-binary columns: %w", err)
	}
	if staleBinaryColumns == 4 {
		if _, err := db.Exec(staleBinaryCDCTrigger); err != nil {
			return errors.Errorf("schema repair: restore sessions_stale_binary_cdc_update: %w", err)
		}
	}
	if err := reconcileHarnessConstraint(db); err != nil {
		return err
	}
	// A missing column fails reads loudly; a missing revision trigger silently
	// disables every session CAS. Do not admit that database as healthy.
	var revisionColumn, revisionTrigger int
	if err := db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'revision'),
		(SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'sessions' AND name = 'sessions_revision_update')`).Scan(&revisionColumn, &revisionTrigger); err != nil {
		return errors.Errorf("schema verification: inspect session revision fence: %w", err)
	}
	if revisionColumn > 0 && revisionTrigger != 1 {
		return errors.New("schema verification: sessions_revision_update trigger is missing; restore the session revision trigger before starting Orchestrator")
	}
	return nil
}

const (
	sessionsHarnessCheckWithoutMuse                   = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'kiro', 'kilocode', 'vibe', 'pi', 'autohand', 'fake'))`
	sessionsHarnessCheckWithMuse                      = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'autohand', 'fake'))`
	sessionsHarnessCheckWithoutMuseQM                 = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'kiro', 'kilocode', 'vibe', 'pi', 'autohand', 'qm', 'fake'))`
	sessionsHarnessCheckWithMuseQM                    = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'autohand', 'qm', 'fake'))`
	sessionsHarnessCheckWithMuseKimchi                = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'autohand', 'fake'))`
	sessionsHarnessCheckWithMuseQMKimchi              = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'autohand', 'qm', 'fake'))`
	sessionsHarnessCheckWithMusePrimeAgent            = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'prime-agent', 'autohand', 'fake'))`
	sessionsHarnessCheckWithMuseQMPrimeAgent          = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'prime-agent', 'autohand', 'qm', 'fake'))`
	sessionsHarnessCheckWithMuseQMLegacyPrimeAgent    = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'autohand', 'qm', 'prime-agent', 'fake'))`
	sessionsHarnessCheckWithMuseKimchiPrimeAgent      = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'fake'))`
	sessionsHarnessCheckWithMuseQMKimchiPrimeAgent    = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'qm', 'fake'))`
	sessionsHarnessCheckWithMuseKimchiPrimeAgentOMP   = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'fake'))`
	sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMP = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'qm', 'fake'))`
)

const (
	sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnreal         = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'unreal-agent', 'fake'))`
	sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnreal       = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'unreal-agent', 'qm', 'fake'))`
	sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealMiMo     = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'unreal-agent', 'mimo-code', 'fake'))`
	sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealMiMo   = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'unreal-agent', 'mimo-code', 'qm', 'fake'))`
	sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealFX       = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'unreal-agent', 'fx', 'fake'))`
	sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealFX     = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'unreal-agent', 'fx', 'qm', 'fake'))`
	sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealFXMiMo   = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'unreal-agent', 'fx', 'mimo-code', 'fake'))`
	sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealFXMiMo = `CHECK (harness IN ('', 'claude-code', 'codex', 'aider', 'opencode', 'grok', 'droid', 'amp', 'agy', 'crush', 'cursor', 'qwen', 'copilot', 'goose', 'auggie', 'continue', 'devin', 'cline', 'kimi', 'muse', 'kiro', 'kilocode', 'vibe', 'pi', 'kimchi', 'prime-agent', 'autohand', 'omp', 'unreal-agent', 'fx', 'mimo-code', 'qm', 'fake'))`
)

func reconcileHarnessConstraint(db *sql.DB) error {
	var schema string
	if err := db.QueryRow(
		`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`,
	).Scan(&schema); err != nil {
		return errors.Errorf("schema verification: inspect sessions harness constraint: %w", err)
	}
	needsNativeAssistant := !strings.Contains(schema, "'hermes'")
	needsMuse := !strings.Contains(schema, "'muse'")
	needsKimchi := !strings.Contains(schema, "'kimchi'")
	needsPrimeAgent := !strings.Contains(schema, "'prime-agent'")
	needsOMP := !strings.Contains(schema, "'omp'")
	needsGemini := !strings.Contains(schema, "'gemini'")
	needsUnreal := !strings.Contains(schema, "'unreal-agent'")
	needsCodewhale := !strings.Contains(schema, "'codewhale'")
	needsMiMo := !strings.Contains(schema, "'mimo-code'")
	needsDeepSeek := !strings.Contains(schema, "'deepseek-harness'")
	needsOpenHands := !strings.Contains(schema, "'openhands'")
	needsDockerAgent := !strings.Contains(schema, "'docker-agent'")
	needsFX := !strings.Contains(schema, "'fx'")
	needsOpenCodeV2 := !strings.Contains(schema, "'opencode-v2'")
	needsMemcode := !strings.Contains(schema, "'memcode'")
	needsCommandCode := !strings.Contains(schema, "'command-code'")
	needsNeovate := !strings.Contains(schema, "'neovate'")
	needsStakpak := !strings.Contains(schema, "'stakpak'")
	needsMiniMaxCode := !strings.Contains(schema, "'minimax-code'")
	needsOpenInterpreter := !strings.Contains(schema, "'open-interpreter'")
	needsTau := !strings.Contains(schema, "'tau'")
	needsMastraCode := !strings.Contains(schema, "'mastra-code'")
	needsFreebuff := !strings.Contains(schema, "'freebuff'")
	needsPerplexity := !strings.Contains(schema, "'perplexity'")
	if !needsNeovate && !needsFreebuff && !needsPerplexity && !needsMastraCode && !needsNativeAssistant && !needsMemcode && !needsStakpak && !needsMuse && !needsKimchi && !needsPrimeAgent && !needsOMP && !needsGemini && !needsUnreal && !needsCodewhale && !needsMiMo && !needsDeepSeek && !needsOpenHands && !needsCommandCode && !needsDockerAgent && !needsFX && !needsOpenCodeV2 && !needsMiniMaxCode && !needsOpenInterpreter && !needsTau {
		return nil
	}
	if _, err := db.Exec(`PRAGMA writable_schema = ON`); err != nil {
		return errors.Errorf("schema repair: enable writable_schema for sessions harness constraint: %w", err)
	}
	if !needsNativeAssistant {
		// Older constraints need exact historical repairs. Temporarily remove
		// Hermes wherever it appears before the final fake entry, apply those
		// repairs, then append Hermes below without removing later harnesses.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''hermes'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Hermes constraint: %w", err)
		}
		needsNativeAssistant = true
	}
	if !needsNeovate {
		// Neovate is also added after the exact historical repairs, so normalize
		// it the same way as Hermes and append it again below.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''neovate'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Neovate constraint: %w", err)
		}
		needsNeovate = true
	}
	if !needsStakpak {
		// Stakpak's migration also inserts it before 'fake', so remove it the
		// same way before the exact repairs and append it again below.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''stakpak'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Stakpak constraint: %w", err)
		}
		needsStakpak = true
	}
	if !needsDockerAgent {
		// Docker Agent must stay last before 'fake' (its migration's Down
		// anchors on "'docker-agent', 'fake'))"), but the appends below would
		// land after it. Remove it the same way and append it again last.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''docker-agent'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Docker Agent constraint: %w", err)
		}
		needsDockerAgent = true
	}
	if !needsMiniMaxCode {
		// MiniMax Code's migration runs after Docker Agent's, so it is last
		// before 'fake' on a fresh database. Remove it the same way and append
		// it again after Docker Agent.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''minimax-code'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize MiniMax Code constraint: %w", err)
		}
		needsMiniMaxCode = true
	}
	if !needsOpenInterpreter {
		// Open Interpreter's migration runs after MiniMax Code's, so it is last
		// before 'fake' on a fresh database. Remove it the same way and append
		// it again after MiniMax Code.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''open-interpreter'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Open Interpreter constraint: %w", err)
		}
		needsOpenInterpreter = true
	}
	if !needsTau {
		// Tau's migration runs after Open Interpreter's, so it is last before
		// 'fake' on a fresh database. Remove it the same way and append it
		// again after Open Interpreter.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''tau'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Tau constraint: %w", err)
		}
		needsTau = true
	}
	if !needsMastraCode {
		// Mastra Code's migration runs after Tau's, so it is last before
		// 'fake' on a fresh database. Remove it the same way and append it
		// again after Tau.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''mastra-code'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Mastra Code constraint: %w", err)
		}
		needsMastraCode = true
	}
	if !needsFreebuff {
		// Freebuff's migration runs after Perplexity's, so it is last before 'fake' on a fresh database.
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''freebuff'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Freebuff constraint: %w", err)
		}
		needsFreebuff = true
	}
	if !needsPerplexity {
		if _, err := db.Exec(`UPDATE sqlite_master SET sql = replace(sql, '''perplexity'', ', '') WHERE type = 'table' AND name = 'sessions'`); err != nil {
			return errors.Errorf("schema repair: normalize Perplexity constraint: %w", err)
		}
		needsPerplexity = true
	}
	type replacement struct {
		old string
		new string
	}
	var repairs []replacement
	if needsMuse {
		repairs = append(repairs,
			replacement{sessionsHarnessCheckWithoutMuse, sessionsHarnessCheckWithMuse},
			replacement{sessionsHarnessCheckWithoutMuseQM, sessionsHarnessCheckWithMuseQM},
		)
	}
	if needsKimchi {
		// After the Muse repair (if any), the constraint will be in one of
		// these known states — each gets Kimchi inserted in the same
		// position as migration 0054 does.
		repairs = append(repairs,
			replacement{sessionsHarnessCheckWithMuse, sessionsHarnessCheckWithMuseKimchi},
			replacement{sessionsHarnessCheckWithMuseQM, sessionsHarnessCheckWithMuseQMKimchi},
			replacement{sessionsHarnessCheckWithMusePrimeAgent, sessionsHarnessCheckWithMuseKimchiPrimeAgent},
			replacement{sessionsHarnessCheckWithMuseQMPrimeAgent, sessionsHarnessCheckWithMuseQMKimchiPrimeAgent},
			replacement{sessionsHarnessCheckWithMuseQMLegacyPrimeAgent, sessionsHarnessCheckWithMuseQMKimchiPrimeAgent},
		)
	}
	if needsPrimeAgent {
		repairs = append(repairs,
			replacement{sessionsHarnessCheckWithMuseKimchi, sessionsHarnessCheckWithMuseKimchiPrimeAgent},
			replacement{sessionsHarnessCheckWithMuseQMKimchi, sessionsHarnessCheckWithMuseQMKimchiPrimeAgent},
		)
	}
	if needsOMP {
		repairs = append(repairs,
			replacement{sessionsHarnessCheckWithMuseKimchiPrimeAgent, sessionsHarnessCheckWithMuseKimchiPrimeAgentOMP},
			replacement{sessionsHarnessCheckWithMuseQMKimchiPrimeAgent, sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMP},
		)
	}
	if needsGemini {
		// Goose runs before reconciliation. A legacy constraint can therefore
		// miss migration 0163, then reach the OMP shape through repairs above.
		// Widen both known variants here without dropping the legacy QM value.
		for _, old := range []string{
			sessionsHarnessCheckWithMuseKimchiPrimeAgentOMP,
			sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMP,
			sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnreal,
			sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnreal,
			sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealFX,
			sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealFX,
			sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealMiMo,
			sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealMiMo,
			sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealFXMiMo,
			sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealFXMiMo,
		} {
			repairs = append(repairs, replacement{old, strings.Replace(old, "'omp'", "'gemini', 'omp'", 1)})
		}
	}
	if needsUnreal {
		repairs = append(repairs,
			replacement{sessionsHarnessCheckWithMuseKimchiPrimeAgentOMP, sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnreal},
			replacement{sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMP, sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnreal},
		)
		for _, old := range []string{sessionsHarnessCheckWithMuseKimchiPrimeAgentOMP, sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMP} {
			withGemini := strings.Replace(old, "'omp'", "'gemini', 'omp'", 1)
			repairs = append(repairs, replacement{withGemini, strings.Replace(withGemini, "'omp'", "'omp', 'unreal-agent'", 1)})
		}
	}
	if needsMiMo {
		withoutGemini := []replacement{
			replacement{sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnreal, sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealMiMo},
			replacement{sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnreal, sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealMiMo},
			replacement{sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealFX, sessionsHarnessCheckWithMuseKimchiPrimeAgentOMPUnrealFXMiMo},
			replacement{sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealFX, sessionsHarnessCheckWithMuseQMKimchiPrimeAgentOMPUnrealFXMiMo},
		}
		for _, r := range withoutGemini {
			repairs = append(repairs, r, replacement{
				strings.Replace(r.old, "'omp'", "'gemini', 'omp'", 1),
				strings.Replace(r.new, "'omp'", "'gemini', 'omp'", 1),
			})
		}
	}
	if needsDeepSeek {
		// Migration 0166 rewrites the current constraint variants by exact string.
		// A database that skipped an earlier harness migration matches none of
		// them, so it reaches this repair with the harness list still missing
		// entries; goose has already run, so nothing else adds this harness. Every
		// variant ends with the retained 'fake' fixture harness, so anchor there
		// instead of enumerating the shapes repaired above.
		repairs = append(repairs, replacement{"'fake'))", "'deepseek-harness', 'fake'))"})
	}
	if needsOpenHands {
		// Migration 0192 rewrites the current constraint variants by exact
		// string. A database that skipped an earlier harness migration matches
		// none of them, so it reaches this repair with the harness list still
		// missing entries; goose has already run, so nothing else adds this
		// harness. Every variant ends with the retained 'fake' fixture harness,
		// so anchor there instead of enumerating the shapes repaired above.
		// This runs after the DeepSeek repair, so a database missing both gets
		// 'deepseek-harness', 'openhands', 'fake' in that order.
		repairs = append(repairs, replacement{"'fake'))", "'openhands', 'fake'))"})
	}
	if needsCodewhale {
		repairs = append(repairs, replacement{"'fake'))", "'codewhale', 'fake'))"})
	}
	if needsCommandCode {
		// Migration 0194 rewrites the constraint by anchoring on the retained
		// 'fake' fixture harness, for the same reason as DeepSeek above. A
		// database that skipped an earlier harness migration reaches this repair
		// without Command Code, so anchor there instead of enumerating shapes.
		repairs = append(repairs, replacement{"'fake'))", "'command-code', 'fake'))"})
	}
	// Append only after the exact legacy recognizers have repaired older lists.
	if needsFX {
		repairs = append(repairs, replacement{"'fake'))", "'fx', 'fake'))"})
	}
	if needsOpenCodeV2 {
		repairs = append(repairs, replacement{"'fake'))", "'opencode-v2', 'fake'))"})
	}
	// Add the new harness only after exact historical variants are repaired.
	if needsNativeAssistant {
		repairs = append(repairs, replacement{"'fake'))", "'hermes', 'fake'))"})
	}
	if needsMemcode {
		repairs = append(repairs, replacement{"'fake'))", "'memcode', 'fake'))"})
	}
	if needsStakpak {
		repairs = append(repairs, replacement{"'fake'))", "'stakpak', 'fake'))"})
	}
	// Docker Agent comes last, matching the migration order of a fresh database.
	if needsDockerAgent {
		repairs = append(repairs, replacement{"'fake'))", "'docker-agent', 'fake'))"})
	}
	// MiniMax Code's migration runs after Docker Agent's, so it follows it.
	if needsMiniMaxCode {
		repairs = append(repairs, replacement{"'fake'))", "'minimax-code', 'fake'))"})
	}
	// Open Interpreter's migration runs after MiniMax Code's, so it follows it.
	if needsOpenInterpreter {
		repairs = append(repairs, replacement{"'fake'))", "'open-interpreter', 'fake'))"})
	}
	// Tau's migration runs after Open Interpreter's, so it follows it.
	if needsTau {
		repairs = append(repairs, replacement{"'fake'))", "'tau', 'fake'))"})
	}
	// Mastra Code's migration runs after Tau's, so it follows it.
	if needsMastraCode {
		repairs = append(repairs, replacement{"'fake'))", "'mastra-code', 'fake'))"})
	}
	if needsPerplexity {
		repairs = append(repairs, replacement{"'fake'))", "'perplexity', 'fake'))"})
	}
	// Freebuff's migration runs after Perplexity's, so it follows it.
	if needsFreebuff {
		repairs = append(repairs, replacement{"'fake'))", "'freebuff', 'fake'))"})
	}
	if needsNeovate {
		repairs = append(repairs, replacement{"'fake'))", "'neovate', 'fake'))"})
	}
	for _, r := range repairs {
		if _, err := db.Exec(
			`UPDATE sqlite_master
SET sql = replace(sql, ?, ?)
WHERE type = 'table' AND name = 'sessions'`,
			r.old,
			r.new,
		); err != nil {
			return errors.Errorf("schema repair: widen sessions harness constraint: %w", err)
		}
	}
	if _, err := db.Exec(`PRAGMA writable_schema = RESET`); err != nil {
		return errors.Errorf("schema repair: reparse sessions harness constraint: %w", err)
	}
	if err := db.QueryRow(
		`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`,
	).Scan(&schema); err != nil {
		return errors.Errorf("schema verification: inspect repaired sessions harness constraint: %w", err)
	}
	if !strings.Contains(schema, "'muse'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Muse and did not match known pre-Muse schema")
	}
	if !strings.Contains(schema, "'kimchi'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Kimchi and did not match known pre-Kimchi schema")
	}
	if !strings.Contains(schema, "'prime-agent'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Prime Agent and did not match known pre-Prime-Agent schema")
	}
	if !strings.Contains(schema, "'omp'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing OMP and did not match known pre-OMP schema")
	}
	if !strings.Contains(schema, "'gemini'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Gemini and did not match known pre-Gemini schema")
	}
	if !strings.Contains(schema, "'unreal-agent'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Unreal Agent and did not match known pre-Unreal-Agent schema")
	}
	if !strings.Contains(schema, "'mimo-code'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing MiMo Code and did not match known pre-MiMo-Code schema: %s", schema)
	}
	if !strings.Contains(schema, "'deepseek-harness'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing DeepSeek Harness and did not match known pre-DeepSeek schema")
	}
	if !strings.Contains(schema, "'codewhale'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Codewhale")
	}
	if !strings.Contains(schema, "'openhands'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing OpenHands and did not match known pre-OpenHands schema")
	}
	if !strings.Contains(schema, "'memcode'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Memcode and did not match known pre-Memcode schema")
	}
	if !strings.Contains(schema, "'minimax-code'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing MiniMax Code and did not match known pre-MiniMax-Code schema")
	}
	if !strings.Contains(schema, "'docker-agent'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Docker Agent")
	}
	if !strings.Contains(schema, "'command-code'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Command Code and did not match known pre-Command-Code schema")
	}
	if !strings.Contains(schema, "'hermes'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing hermes")
	}
	if !strings.Contains(schema, "'stakpak'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Stakpak")
	}
	if !strings.Contains(schema, "'open-interpreter'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Open Interpreter")
	}
	if !strings.Contains(schema, "'tau'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Tau")
	}
	if !strings.Contains(schema, "'mastra-code'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Mastra Code")
	}
	if !strings.Contains(schema, "'perplexity'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Perplexity")
	}
	if !strings.Contains(schema, "'freebuff'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Freebuff")
	}
	if !strings.Contains(schema, "'neovate'") {
		return errors.Errorf("schema repair: sessions harness constraint is missing Neovate Code")
	}
	return nil
}
