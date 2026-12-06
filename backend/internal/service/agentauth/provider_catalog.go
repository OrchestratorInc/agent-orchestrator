package agentauth

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

// catalogKeyMethod is the login method for a key whose provider the user
// picks from the harness's own provider catalog.
const catalogKeyMethod = "provider_key"

// CatalogProvider is one provider from a harness's own catalog that AO can
// configure with a key alone. Providers that also need a region, account,
// or endpoint stay with the harness's native sign-in.
type CatalogProvider struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Env is the first environment variable the harness reads for the key.
	Env    string `json:"env,omitempty"`
	Models int    `json:"models"`
}

type catalogEntry struct {
	CatalogProvider
	models []string
}

// providerCatalog lists a harness's providers, from a catalog file the
// harness keeps on disk (path and read) or a table generated from its
// release (static), and saves a key in that harness's own credential store.
type providerCatalog struct {
	path func() (string, error)
	read func([]byte) ([]catalogEntry, error)
	// load, when set, reads the catalog out of the database at path instead
	// of reading path as the catalog itself.
	load   func(path string) ([]byte, error)
	static []CatalogProvider
	save   func(ctx context.Context, harness catalogHarness, providerID, key string) error
}

// catalogHarness is what a save needs to reach the installed harness.
type catalogHarness struct {
	binary  string
	workDir string
	command func(context.Context, string, ...string) *exec.Cmd
}

var providerCatalogs = map[string]providerCatalog{
	"opencode": {path: openCodeCatalogPath, read: readModelsDevCatalog, save: func(ctx context.Context, _ catalogHarness, providerID, key string) error {
		return saveOpenCodeProviderKey(ctx, providerID, key)
	}},
	// OpenCode 2 uses OpenCode's provider IDs, but caches its catalog and keeps
	// keys in its own database, which only its own CLI writes.
	"opencode-v2": {path: openCodeV2CatalogPath, load: loadOpenCodeV2Catalog, read: readModelsDevCatalog, save: saveOpenCodeV2ProviderKey},
	"pi": {static: piCatalog, save: func(ctx context.Context, _ catalogHarness, providerID, key string) error {
		return savePiProviderKey(ctx, providerID, key)
	}},
	"omp":       {static: ompCatalog, save: saveOMPProviderKey},
	"kilocode":  {path: kiloCatalogPath, read: readModelsDevCatalog, save: saveKiloProviderKey},
	"mimo-code": {path: mimoCatalogPath, read: readModelsDevCatalog, save: saveMiMoProviderKey},
	"crush":     {path: crushCatalogPath, read: readCatwalkCatalog, save: saveCrushProviderKey},
}

var (
	catalogProviderID = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	// A variable that holds the key itself, not a region, account, or URL.
	catalogKeyVariable = regexp.MustCompile(`^[A-Z][A-Z0-9_]*(_API_KEY|_APIKEY|_KEY|_TOKEN)$`)
)

const maxCatalogBytes = 64 << 20

// catalogStamp identifies one version of a catalog's source.
type catalogStamp struct {
	modTime time.Time
	size    int64
	// walModTime and walSize stamp a database catalog's write-ahead log,
	// where its newest writes land before reaching the database file.
	walModTime time.Time
	walSize    int64
}

func (a catalogStamp) same(b catalogStamp) bool {
	return a.modTime.Equal(b.modTime) && a.size == b.size && a.walModTime.Equal(b.walModTime) && a.walSize == b.walSize
}

// catalogRetryDelay is how long a failed load stands before the next caller
// reads the unchanged source again, so a lock that clears without a write
// does not keep the catalog unavailable, and queued callers do not each wait.
const catalogRetryDelay = 10 * time.Second

// catalogCacheEntry holds what stamp's source parsed to. A load that failed
// has no entries and a retryAt, after which the entry no longer counts.
type catalogCacheEntry struct {
	stamp   catalogStamp
	entries []catalogEntry
	retryAt time.Time
}

var (
	// catalogCacheMu guards only the two maps; a load runs under its own
	// path's lock, so a slow database never holds up another catalog.
	catalogCacheMu sync.Mutex
	catalogCache   = map[string]catalogCacheEntry{}
	catalogLoads   = map[string]*sync.Mutex{}
)

func cachedCatalog(path string, stamp catalogStamp) ([]catalogEntry, bool) {
	catalogCacheMu.Lock()
	defer catalogCacheMu.Unlock()
	cached, ok := catalogCache[path]
	if !ok || !cached.stamp.same(stamp) || (!cached.retryAt.IsZero() && !time.Now().Before(cached.retryAt)) {
		return nil, false
	}
	return cached.entries, true
}

func catalogLoadLock(path string) *sync.Mutex {
	catalogCacheMu.Lock()
	defer catalogCacheMu.Unlock()
	lock, ok := catalogLoads[path]
	if !ok {
		lock = &sync.Mutex{}
		catalogLoads[path] = lock
	}
	return lock
}

// catalogProviders returns agentID's key-only providers sorted by name, or
// ok=false when the harness has no readable catalog on this machine.
func catalogProviders(agentID string) ([]catalogEntry, bool) {
	catalog, ok := providerCatalogs[agentID]
	if !ok {
		return nil, false
	}
	if catalog.static != nil {
		entries := make([]catalogEntry, len(catalog.static))
		for i, provider := range catalog.static {
			entries[i] = catalogEntry{CatalogProvider: provider}
		}
		return entries, len(entries) > 0
	}
	path, err := catalog.path()
	if err != nil {
		return nil, false
	}
	info, err := os.Lstat(path)
	// A database holds much more than its catalog; load bounds what it reads.
	if err != nil || !info.Mode().IsRegular() || (catalog.load == nil && info.Size() > maxCatalogBytes) {
		return nil, false
	}
	stamp := catalogStamp{modTime: info.ModTime(), size: info.Size()}
	if catalog.load != nil {
		if wal, err := os.Lstat(path + "-wal"); err == nil {
			stamp.walModTime, stamp.walSize = wal.ModTime(), wal.Size()
		}
	}
	if entries, ok := cachedCatalog(path, stamp); ok {
		return entries, len(entries) > 0
	}
	lock := catalogLoadLock(path)
	lock.Lock()
	defer lock.Unlock()
	// Another caller may have loaded this version while this one waited.
	if entries, ok := cachedCatalog(path, stamp); ok {
		return entries, len(entries) > 0
	}
	entries, err := loadCatalog(catalog, path)
	cached := catalogCacheEntry{stamp: stamp, entries: entries}
	if err != nil {
		cached.retryAt = time.Now().Add(catalogRetryDelay)
	}
	catalogCacheMu.Lock()
	catalogCache[path] = cached
	catalogCacheMu.Unlock()
	return entries, len(entries) > 0
}

// loadCatalog reads and parses catalog's providers at path, sorted by name.
func loadCatalog(catalog providerCatalog, path string) ([]catalogEntry, error) {
	var data []byte
	var err error
	if catalog.load != nil {
		data, err = catalog.load(path)
	} else {
		data, err = readCatalogFile(path)
	}
	if err != nil {
		return nil, err
	}
	if len(data) > maxCatalogBytes {
		return nil, errors.New("catalog is too large")
	}
	entries, err := catalog.read(data)
	if err != nil {
		return nil, err
	}
	sort.Slice(entries, func(i, j int) bool {
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})
	return entries, nil
}

func readCatalogFile(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	return io.ReadAll(io.LimitReader(file, maxCatalogBytes+1))
}

// readModelsDevCatalog reads the models.dev catalog shape:
// {"<id>": {"id", "name", "env": [...], "models": {"<model>": {...}}}}.
func readModelsDevCatalog(data []byte) ([]catalogEntry, error) {
	var raw map[string]struct {
		ID     string                     `json:"id"`
		Name   string                     `json:"name"`
		Env    []string                   `json:"env"`
		Models map[string]json.RawMessage `json:"models"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	out := make([]catalogEntry, 0, len(raw))
	for id, provider := range raw {
		if !catalogProviderID.MatchString(id) || len(provider.Env) == 0 {
			continue
		}
		keyOnly := true
		for _, name := range provider.Env {
			if !catalogKeyVariable.MatchString(name) {
				keyOnly = false
				break
			}
		}
		if !keyOnly {
			continue
		}
		name := strings.TrimSpace(provider.Name)
		if name == "" || len(name) > 128 || strings.ContainsFunc(name, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
			name = id
		}
		models := make([]string, 0, len(provider.Models))
		for model := range provider.Models {
			if providerModelID.MatchString(model) {
				models = append(models, model)
			}
		}
		sort.Strings(models)
		out = append(out, catalogEntry{CatalogProvider: CatalogProvider{ID: id, Name: name, Env: provider.Env[0], Models: len(models)}, models: models})
	}
	return out, nil
}

func openCodeCatalogPath() (string, error) {
	cache := strings.TrimSpace(os.Getenv("XDG_CACHE_HOME"))
	if !filepath.IsAbs(cache) {
		home, err := os.UserHomeDir()
		if err != nil || home == "" {
			return "", errors.New("home directory is unavailable")
		}
		cache = filepath.Join(home, ".cache")
	}
	return filepath.Join(cache, "opencode", "models.json"), nil
}

// openCodeV2CatalogPath is OpenCode 2's own database in the data home its
// sessions run with. OpenCode 2 never writes OpenCode's models.json: it caches
// its models.dev catalog in this database's kv table instead.
func openCodeV2CatalogPath() (string, error) {
	home, err := opencode.V2DataHome()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "opencode", "opencode.db"), nil
}

// openCodeV2CatalogKey is the kv key OpenCode 2 caches the catalog from its
// default models.dev endpoint under.
const openCodeV2CatalogKey = "models-dev:v2:catalog"

// loadOpenCodeV2Catalog reads the catalog OpenCode 2 cached in its kv table,
// with the database opened read-only. The row holds
// {"updatedAt", "digest", "body"}, where body is the catalog's JSON text.
func loadOpenCodeV2Catalog(path string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	db, err := sql.Open("sqlite", opencode.ReadOnlyDSN(path, 2000))
	if err != nil {
		return nil, err
	}
	defer func() { _ = db.Close() }()
	var value []byte
	if err := db.QueryRowContext(ctx, `SELECT value FROM kv WHERE key = ? AND length(value) <= ?`, openCodeV2CatalogKey, maxCatalogBytes).Scan(&value); err != nil {
		return nil, err
	}
	var cached struct {
		Body json.RawMessage `json:"body"`
	}
	if err := json.Unmarshal(value, &cached); err != nil {
		return nil, err
	}
	var text string
	if err := json.Unmarshal(cached.Body, &text); err == nil {
		return []byte(text), nil
	}
	return cached.Body, nil
}

// saveOpenCodeProviderKey stores an API key under providerID in OpenCode's
// auth.json, the same record OpenCode writes after `opencode auth login`.
func saveOpenCodeProviderKey(ctx context.Context, providerID, key string) error {
	return saveOpenCodeAPIKey(ctx, providerID+"_key", key)
}

// CatalogProviders lists the key-only providers in agentID's own catalog.
func (s *Service) CatalogProviders(_ context.Context, agentID string) ([]CatalogProvider, error) {
	if _, ok := planByAgentID[agentID]; !ok {
		return nil, apierr.Invalid("AGENT_AUTH_TARGET_UNKNOWN", "Unknown agent authentication target.", nil)
	}
	entries, ok := catalogProviders(agentID)
	if !ok {
		return nil, apierr.NotFound("AGENT_AUTH_CATALOG_UNAVAILABLE", "This harness has no provider catalog on this device. Run it once, or use its native sign-in.")
	}
	out := make([]CatalogProvider, len(entries))
	for i, entry := range entries {
		out[i] = entry.CatalogProvider
	}
	return out, nil
}

// CatalogModels lists the model IDs agentID's catalog offers for providerID.
func (s *Service) CatalogModels(_ context.Context, agentID, providerID string) ([]string, error) {
	entry, err := catalogProvider(agentID, providerID)
	if err != nil {
		return nil, err
	}
	return append([]string(nil), entry.models...), nil
}

func catalogProvider(agentID, providerID string) (catalogEntry, error) {
	entries, ok := catalogProviders(agentID)
	if !ok {
		return catalogEntry{}, apierr.NotFound("AGENT_AUTH_CATALOG_UNAVAILABLE", "This harness has no provider catalog on this device.")
	}
	for _, entry := range entries {
		if entry.ID == providerID {
			return entry, nil
		}
	}
	return catalogEntry{}, apierr.Invalid("AGENT_AUTH_PROVIDER_UNKNOWN", "Choose a provider from this harness's catalog.", nil)
}

// saveCatalogKey writes key for providerID to the harness's own store. The
// caller holds the harness's login reservation.
func (s *Service) saveCatalogKey(ctx context.Context, plan Plan, providerID, key string) error {
	agentID := plan.AgentID
	if _, err := catalogProvider(agentID, providerID); err != nil {
		return err
	}
	harness, err := s.keyHarness(plan)
	if err != nil {
		return err
	}
	return providerCatalogs[agentID].save(ctx, harness, providerID, key)
}

// keyHarness is what a key save needs to run plan's installed CLI.
func (s *Service) keyHarness(plan Plan) (catalogHarness, error) {
	harness := catalogHarness{command: s.commandContext}
	if len(plan.command) > 0 {
		harness.binary = plan.command[0]
	}
	if s.dataDir != "" {
		// A neutral directory, so a harness that reads .env files from its
		// working directory never picks up a project's.
		harness.workDir = filepath.Join(s.dataDir, authWorkspaceRootName, "ui-"+plan.AgentID)
		if err := os.MkdirAll(harness.workDir, 0o700); err != nil {
			return catalogHarness{}, apierr.Unavailable("AGENT_AUTH_WORKSPACE_UNAVAILABLE", "The login workspace could not be prepared.")
		}
	}
	return harness, nil
}
