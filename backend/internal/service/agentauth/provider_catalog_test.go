package agentauth

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"
)

const openCodeTestCatalog = `{
	"zeta": {"id": "zeta", "name": "Zeta AI", "env": ["ZETA_API_KEY"], "models": {"zeta-2": {}, "zeta-1": {}}},
	"google": {"id": "google", "name": "Google", "env": ["GOOGLE_API_KEY", "GEMINI_API_KEY"], "models": {"gemini-2.5-pro": {}}},
	"azure": {"id": "azure", "name": "Azure", "env": ["AZURE_RESOURCE_NAME", "AZURE_API_KEY"], "models": {}},
	"Bad ID": {"id": "bad", "name": "Bad", "env": ["BAD_API_KEY"], "models": {}}
}`

func writeOpenCodeCatalog(t *testing.T) (dataDir string) {
	t.Helper()
	cache := t.TempDir()
	dataDir = t.TempDir()
	t.Setenv("XDG_CACHE_HOME", cache)
	t.Setenv("OPENCODE_DATA_DIR", dataDir)
	if err := os.MkdirAll(filepath.Join(cache, "opencode"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cache, "opencode", "models.json"), []byte(openCodeTestCatalog), 0o600); err != nil {
		t.Fatal(err)
	}
	return dataDir
}

func TestOpenCodeCatalogListsKeyOnlyProviders(t *testing.T) {
	writeOpenCodeCatalog(t)
	svc := NewWithAgentResolver(foundExecutable("opencode"), nil, nil, t.TempDir())
	providers, err := svc.CatalogProviders(t.Context(), "opencode")
	if err != nil || len(providers) != 2 || providers[0].ID != "google" || providers[1].ID != "zeta" || providers[1].Models != 2 {
		t.Fatalf("CatalogProviders = %+v, %v", providers, err)
	}
	models, err := svc.CatalogModels(t.Context(), "opencode", "zeta")
	if err != nil || len(models) != 2 || models[0] != "zeta-1" {
		t.Fatalf("CatalogModels = %v, %v", models, err)
	}
	if _, err := svc.CatalogModels(t.Context(), "opencode", "azure"); err == nil {
		t.Fatal("offered a provider that needs more than a key")
	}
	if _, err := svc.CatalogProviders(t.Context(), "goose"); err == nil {
		t.Fatal("listed a catalog for a harness without one")
	}
	methods := loginMethods("opencode")
	if len(methods) != 2 || methods[0].ID != catalogKeyMethod || !methods[0].Secret || methods[1].ID != "native" {
		t.Fatalf("OpenCode methods = %+v", methods)
	}
}

func TestOpenCodeCatalogKeyIsSavedInNativeStore(t *testing.T) {
	dataDir := writeOpenCodeCatalog(t)
	svc := NewWithAgentResolver(foundExecutable("opencode"), nil, nil, t.TempDir())
	login, err := svc.StartLoginWithOptions(t.Context(), "opencode", catalogKeyMethod, "zeta-secret", LoginOptions{Provider: "zeta"})
	if err != nil || login.Status != "succeeded" {
		t.Fatalf("catalog login = %+v, %v", login, err)
	}
	data, err := os.ReadFile(filepath.Join(dataDir, "auth.json"))
	if err != nil {
		t.Fatal(err)
	}
	var auth map[string]struct{ Type, Key string }
	if err := json.Unmarshal(data, &auth); err != nil || auth["zeta"].Type != "api" || auth["zeta"].Key != "zeta-secret" {
		t.Fatalf("auth.json = %s, %v", data, err)
	}
	for _, tc := range []struct {
		name string
		opts LoginOptions
	}{
		{"unknown provider", LoginOptions{Provider: "azure"}},
		{"missing provider", LoginOptions{}},
		{"model", LoginOptions{Provider: "zeta", Model: "zeta-1"}},
		{"device", LoginOptions{Provider: "zeta", Device: new(true)}},
	} {
		if _, err := svc.StartLoginWithOptions(t.Context(), "opencode", catalogKeyMethod, "secret", tc.opts); err == nil {
			t.Fatalf("%s: accepted", tc.name)
		}
	}
	if _, err := svc.StartLoginWithOptions(t.Context(), "opencode", "native", "", LoginOptions{Provider: "zeta"}); err == nil {
		t.Fatal("accepted a provider for a native login")
	}
}

func TestOpenCodeV2CatalogKeyIsImportedThroughItsCLI(t *testing.T) {
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("needs /bin/sh")
	}
	// OpenCode 1's models.json is not OpenCode 2's catalog.
	writeOpenCodeCatalog(t)
	dataHome := t.TempDir()
	t.Setenv("XDG_DATA_HOME", dataHome)
	if methods := loginMethods("opencode-v2"); len(methods) == 0 || methods[0].ID != "anthropic_key" {
		t.Fatalf("OpenCode 2 methods without its own catalog = %+v", methods)
	}
	dbDir := filepath.Join(dataHome, "opencode-v2-home", "opencode")
	if err := os.MkdirAll(dbDir, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(dbDir, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	// Like OpenCode's own, so each write lands in the write-ahead log.
	if _, err := db.Exec(`PRAGMA journal_mode=WAL`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, time_created INTEGER, time_updated INTEGER)`); err != nil {
		t.Fatal(err)
	}
	// Before OpenCode 2 has fetched the catalog, the fixed methods remain.
	if methods := loginMethods("opencode-v2"); len(methods) == 0 || methods[0].ID != "anthropic_key" {
		t.Fatalf("OpenCode 2 methods before its catalog is cached = %+v", methods)
	}
	value, _ := json.Marshal(map[string]any{"updatedAt": 1, "digest": "x", "body": openCodeTestCatalog})
	if _, err := db.Exec(`INSERT INTO kv (key, value) VALUES (?, ?)`, "models-dev:v2:catalog", string(value)); err != nil {
		t.Fatal(err)
	}
	methods := loginMethods("opencode-v2")
	if len(methods) != 2 || methods[0].ID != catalogKeyMethod || !methods[0].Secret || methods[1].ID != "native" {
		t.Fatalf("OpenCode 2 methods = %+v", methods)
	}
	if providers, ok := catalogProviders("opencode-v2"); !ok || len(providers) != 2 || providers[0].ID != "google" || providers[1].ID != "zeta" {
		t.Fatalf("OpenCode 2 catalog = %+v, %v", providers, ok)
	}
	svc := NewWithAgentResolver(foundExecutable("opencode"), nil, nil, t.TempDir())
	calls, capture := fakeOpenCodeV2Auth(t, svc, 0)
	if _, err := svc.StartLoginWithOptions(t.Context(), "opencode-v2", catalogKeyMethod, "zeta-secret", LoginOptions{Provider: "zeta"}); err != nil {
		t.Fatal(err)
	}
	checkOpenCodeV2Import(t, *calls, capture, "zeta", "zeta-secret")
	if _, err := svc.StartLoginWithOptions(t.Context(), "opencode-v2", catalogKeyMethod, "secret", LoginOptions{Provider: "azure"}); err == nil {
		t.Fatal("accepted a provider that needs more than a key")
	}
}

// fakeOpenCodeV2Auth stands in for OpenCode 2's `auth import` and `auth
// switch`. It records each call's arguments, and the import's stdin and
// XDG_DATA_HOME in capture; switch exits with switchExit.
func fakeOpenCodeV2Auth(t *testing.T, svc *Service, switchExit int) (calls *[][]string, capture string) {
	t.Helper()
	calls, capture = &[][]string{}, t.TempDir()
	svc.commandContext = func(ctx context.Context, _ string, args ...string) *exec.Cmd {
		*calls = append(*calls, args)
		if len(args) > 1 && args[1] == "switch" {
			return exec.CommandContext(ctx, "/bin/sh", "-c", `echo "no such credential" >&2; exit "$0"`, strconv.Itoa(switchExit))
		}
		return exec.CommandContext(ctx, "/bin/sh", "-c", `cat > "$0/import.json" && printf %s "$XDG_DATA_HOME" > "$0/home" && printf %s "$OPENCODE_DB" > "$0/db"`, capture)
	}
	return calls, capture
}

// checkOpenCodeV2Import checks that key was imported for provider in OpenCode
// 2's data home, then selected by the imported credential's ID.
func checkOpenCodeV2Import(t *testing.T, calls [][]string, capture, provider, key string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(capture, "import.json"))
	if err != nil {
		t.Fatal(err)
	}
	var credentials []struct {
		ID            string `json:"id"`
		IntegrationID string `json:"integrationID"`
		Value         struct{ Type, Key string }
	}
	if err := json.Unmarshal(data, &credentials); err != nil || len(credentials) != 1 || credentials[0].ID == "" ||
		credentials[0].IntegrationID != provider || credentials[0].Value.Type != "key" || credentials[0].Value.Key != key {
		t.Fatalf("import payload = %s, %v", data, err)
	}
	want := [][]string{{"auth", "import", "--standalone"}, {"auth", "switch", provider, credentials[0].ID, "--standalone"}}
	if len(calls) != len(want) || !slices.Equal(calls[0], want[0]) || !slices.Equal(calls[1], want[1]) {
		t.Fatalf("calls = %v, want %v", calls, want)
	}
	if home, err := os.ReadFile(filepath.Join(capture, "home")); err != nil || string(home) != os.Getenv("XDG_DATA_HOME") {
		t.Fatalf("XDG_DATA_HOME = %q, %v", home, err)
	}
	if db, err := os.ReadFile(filepath.Join(capture, "db")); err != nil || string(db) != filepath.Join(os.Getenv("XDG_DATA_HOME"), "opencode-v2-home", "opencode", "opencode.db") {
		t.Fatalf("OPENCODE_DB = %q, %v", db, err)
	}
}

func TestPiLockGivesUpOnAStaleLockItCannotRemove(t *testing.T) {
	path := filepath.Join(t.TempDir(), "auth.json")
	lock := path + ".lock"
	// A stale lock that is not empty can't be removed, so it can't be taken over.
	if err := os.MkdirAll(filepath.Join(lock, "held"), 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(lock, old, old); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := lockPiAuth(ctx, path)
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("locked over a lock it could not remove")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the lock wait never ended")
	}
}

func TestPiAgentDirExpandsHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PI_CODING_AGENT_DIR", "~/pi-agent")
	if dir, err := piAgentDir(); err != nil || dir != filepath.Join(home, "pi-agent") {
		t.Fatalf("piAgentDir = %q, %v", dir, err)
	}
	t.Setenv("PI_CODING_AGENT_DIR", "relative/pi")
	if _, err := piAgentDir(); err == nil {
		t.Fatal("accepted a relative Pi directory")
	}
}

func TestPiCatalogKeyIsEscapedAndKeepsOtherEntries(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", dir)
	if err := os.WriteFile(filepath.Join(dir, "auth.json"), []byte(`{"zai":{"type":"oauth","access":"a","refresh":"r","expires":1}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	svc := NewWithAgentResolver(foundExecutable("pi"), nil, nil, t.TempDir())
	if methods := loginMethods("pi"); methods[0].ID != catalogKeyMethod {
		t.Fatalf("Pi methods = %+v", methods)
	}
	if _, err := svc.StartLoginWithOptions(t.Context(), "pi", catalogKeyMethod, "!sk-$HOME", LoginOptions{Provider: "anthropic"}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "auth.json"))
	if err != nil {
		t.Fatal(err)
	}
	var auth map[string]map[string]any
	if err := json.Unmarshal(data, &auth); err != nil || auth["anthropic"]["type"] != "api_key" || auth["anthropic"]["key"] != "$!sk-$$HOME" || auth["zai"]["type"] != "oauth" {
		t.Fatalf("auth.json = %s, %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "auth.json.lock")); !os.IsNotExist(err) {
		t.Fatal("left Pi's lock behind")
	}
	if _, err := svc.StartLoginWithOptions(t.Context(), "pi", catalogKeyMethod, "key", LoginOptions{Provider: "amazon-bedrock"}); err == nil {
		t.Fatal("accepted a provider that needs more than a key")
	}
}

func TestOMPCatalogKeyIsImportedThroughItsCLI(t *testing.T) {
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("needs /bin/sh")
	}
	capture := filepath.Join(t.TempDir(), "import.json")
	var argv []string
	svc := NewWithAgentResolver(foundExecutable("omp"), nil, nil, t.TempDir())
	svc.commandContext = func(ctx context.Context, name string, args ...string) *exec.Cmd {
		argv = append([]string{name}, args...)
		return exec.CommandContext(ctx, "/bin/sh", "-c", `cat > "$0"`, capture)
	}
	if _, err := svc.StartLoginWithOptions(t.Context(), "omp", catalogKeyMethod, "sk-omp", LoginOptions{Provider: "openrouter"}); err != nil {
		t.Fatal(err)
	}
	if len(argv) != 4 || argv[1] != "auth" || argv[2] != "import" || argv[3] != "-" {
		t.Fatalf("argv = %v", argv)
	}
	data, err := os.ReadFile(capture)
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		Version     int `json:"version"`
		Credentials []struct {
			Provider   string            `json:"provider"`
			Credential map[string]string `json:"credential"`
		} `json:"credentials"`
	}
	if err := json.Unmarshal(data, &payload); err != nil || payload.Version != 1 || len(payload.Credentials) != 1 ||
		payload.Credentials[0].Provider != "openrouter" || payload.Credentials[0].Credential["key"] != "sk-omp" || payload.Credentials[0].Credential["source"] != "login" {
		t.Fatalf("import payload = %s, %v", data, err)
	}
	if _, err := svc.StartLoginWithOptions(t.Context(), "omp", catalogKeyMethod, "!cat ~/.ssh/id_rsa", LoginOptions{Provider: "openrouter"}); err == nil {
		t.Fatal("accepted a key OMP would run as a shell command")
	}
}

func TestFailedCatalogLoadIsRetriedAfterADelay(t *testing.T) {
	path := filepath.Join(t.TempDir(), "opencode.db")
	stamp := catalogStamp{modTime: time.Unix(1, 0), size: 1}
	set := func(entry catalogCacheEntry) {
		catalogCacheMu.Lock()
		catalogCache[path] = entry
		catalogCacheMu.Unlock()
	}
	t.Cleanup(func() {
		catalogCacheMu.Lock()
		delete(catalogCache, path)
		catalogCacheMu.Unlock()
	})
	// A catalog that loaded with no providers stays loaded.
	set(catalogCacheEntry{stamp: stamp})
	if _, ok := cachedCatalog(path, stamp); !ok {
		t.Fatal("an empty catalog that loaded was not cached")
	}
	// A failed load stands until its retry time, even with the same stamp.
	set(catalogCacheEntry{stamp: stamp, retryAt: time.Now().Add(time.Hour)})
	if _, ok := cachedCatalog(path, stamp); !ok {
		t.Fatal("a failed load was retried before its delay")
	}
	set(catalogCacheEntry{stamp: stamp, retryAt: time.Now().Add(-time.Second)})
	if _, ok := cachedCatalog(path, stamp); ok {
		t.Fatal("a failed load was not retried after its delay")
	}
}
