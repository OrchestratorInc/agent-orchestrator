package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func newTestService(t *testing.T, workDir string) *Service {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "claude-home")
	return New(func(string) (string, error) { return dir, nil }, func(_ context.Context, _ string) (string, error) {
		return workDir, nil
	}, func(string, string) bool { return true })
}

func str(v string) *string { return &v }

func readEnvMap(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode %s: %v", path, err)
	}
	env, _ := doc["env"].(map[string]any)
	if env == nil {
		env = map[string]any{}
	}
	return env
}

func TestSetAppTriStatePersistsToFile(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "claude-home")
	svc := New(func(string) (string, error) { return dir, nil }, func(_ context.Context, _ string) (string, error) { return "", nil }, nil)
	path := filepath.Join(dir, "settings.json")

	cfg, err := svc.Set(context.Background(), SetInput{Scope: ScopeApp, BaseURL: str(" https://gw.example "), Token: str("tok"), Model: str("glm-5")})
	if err != nil {
		t.Fatalf("set: %v", err)
	}
	if cfg.App.BaseURL != "https://gw.example" || !cfg.App.TokenSet || cfg.Effective.Source != "app" {
		t.Fatalf("config=%+v", cfg)
	}
	env := readEnvMap(t, path)
	if env["ANTHROPIC_BASE_URL"] != "https://gw.example" || env["ANTHROPIC_AUTH_TOKEN"] != "tok" || env["ANTHROPIC_MODEL"] != "glm-5" {
		t.Fatalf("env=%v", env)
	}
	// These files may hold an auth token: owner-only, even when fresh.
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("mode=%v err=%v, want 0600", info, err)
	}

	// Token-only rotation: nil keys stay, the cleared model key disappears.
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeApp, Token: str("tok2"), Model: str("")}); err != nil {
		t.Fatalf("rotate: %v", err)
	}
	env = readEnvMap(t, path)
	if env["ANTHROPIC_AUTH_TOKEN"] != "tok2" {
		t.Fatalf("token=%v", env)
	}
	if _, cleared := env["ANTHROPIC_MODEL"]; cleared {
		t.Fatalf("model should be deleted, got %v", env)
	}
	if env["ANTHROPIC_BASE_URL"] != "https://gw.example" {
		t.Fatalf("baseURL must survive rotation, got %v", env)
	}
}

func TestSetProjectOverridesAppInEffective(t *testing.T) {
	workDir := t.TempDir()
	svc := newTestService(t, workDir)
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeApp, BaseURL: str("https://app.example")}); err != nil {
		t.Fatalf("set app: %v", err)
	}
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeProject, ProjectID: "p1", BaseURL: str("https://proj.example"), Model: str("m")}); err != nil {
		t.Fatalf("set project: %v", err)
	}
	cfg, err := svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.Effective.BaseURL != "https://proj.example" || cfg.Effective.Source != "project" {
		t.Fatalf("effective=%+v", cfg.Effective)
	}
	if cfg.Project == nil || cfg.Project.Model != "m" {
		t.Fatalf("project=%+v", cfg.Project)
	}

	// Clearing the whole project entry falls back to app.
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeProject, ProjectID: "p1", BaseURL: str(""), Model: str("")}); err != nil {
		t.Fatalf("clear project: %v", err)
	}
	cfg, err = svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get after clear: %v", err)
	}
	if cfg.Effective.Source != "app" || cfg.Effective.BaseURL != "https://app.example" {
		t.Fatalf("effective after clear=%+v", cfg.Effective)
	}
}

// The launch resolver folds scopes per key: a project entry that stores only
// a token keeps inheriting the app's base URL and model, and Effective must
// report exactly that mix.
func TestEffectiveProjectTokenOnlyKeepsAppValues(t *testing.T) {
	workDir := t.TempDir()
	svc := newTestService(t, workDir)
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeApp, BaseURL: str("https://app.example"), Model: str("glm-5")}); err != nil {
		t.Fatalf("set app: %v", err)
	}
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeProject, ProjectID: "p1", Token: str("proj-tok")}); err != nil {
		t.Fatalf("set project: %v", err)
	}
	cfg, err := svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.Effective.BaseURL != "https://app.example" || cfg.Effective.Model != "glm-5" {
		t.Fatalf("effective must keep the app's URL and model: %+v", cfg.Effective)
	}
	if !cfg.Project.TokenSet || cfg.Effective.Source != "app" {
		t.Fatalf("project=%+v effective=%+v", cfg.Project, cfg.Effective)
	}
}

// A present-but-empty value in settings.local.json shadows the project file's
// value, the way the launch merge treats explicit empty entries.
func TestProjectLocalEmptyValueShadowsProjectEntry(t *testing.T) {
	workDir := t.TempDir()
	claudeDir := filepath.Join(workDir, ".claude")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, "settings.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://proj.example"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, "settings.local.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":""}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	svc := newTestService(t, workDir)
	cfg, err := svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.Project == nil || cfg.Project.BaseURL != "" {
		t.Fatalf("the empty local value must shadow the project URL: %+v", cfg.Project)
	}
	if cfg.Effective.BaseURL != "" || cfg.Effective.Source != "project" {
		t.Fatalf("effective=%+v", cfg.Effective)
	}
}

func TestProjectLocalSettingsWinInEffective(t *testing.T) {
	workDir := t.TempDir()
	claudeDir := filepath.Join(workDir, ".claude")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, "settings.local.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://local.example"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	svc := newTestService(t, workDir)
	cfg, err := svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.Effective.BaseURL != "https://local.example" {
		t.Fatalf("effective=%+v", cfg.Effective)
	}
	// A UI save still targets settings.json, not settings.local.json.
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeProject, ProjectID: "p1", BaseURL: str("https://proj.example")}); err != nil {
		t.Fatalf("set: %v", err)
	}
	if env := readEnvMap(t, filepath.Join(claudeDir, "settings.json")); env["ANTHROPIC_BASE_URL"] != "https://proj.example" {
		t.Fatalf("settings.json=%v", env)
	}
}

func TestSetPreservesForeignKeys(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	existing := `{
  "model": "opus",
  "permissions": {"allow": ["Bash"]},
  "env": {"ANTHROPIC_BASE_URL": "https://old.example", "OTHER_KEY": "keep"}
}`
	// A file another tool created group-readable must not stay that way once a
	// token may be written into it.
	if err := os.WriteFile(path, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}
	svc := New(func(string) (string, error) { return dir, nil }, func(_ context.Context, _ string) (string, error) { return "", nil }, nil)
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeApp, BaseURL: str("https://new.example")}); err != nil {
		t.Fatalf("set: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if doc["model"] != "opus" {
		t.Fatalf("model=%v", doc["model"])
	}
	perms, ok := doc["permissions"].(map[string]any)
	if !ok || len(perms["allow"].([]any)) != 1 {
		t.Fatalf("permissions=%v", doc["permissions"])
	}
	env := doc["env"].(map[string]any)
	if env["OTHER_KEY"] != "keep" || env["ANTHROPIC_BASE_URL"] != "https://new.example" {
		t.Fatalf("env=%v", env)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode=%v, want owner-only 0600", info.Mode().Perm())
	}
}

func TestSetRejectsBadScopeURLAndProject(t *testing.T) {
	svc := newTestService(t, t.TempDir())
	ctx := context.Background()
	for _, in := range []SetInput{
		{Scope: "galaxy"},
		{Scope: ScopeProject},
		{Scope: ScopeApp, BaseURL: str("ftp://x")},
	} {
		if _, err := svc.Set(ctx, in); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("input=%+v err=%v, want ErrInvalidInput", in, err)
		}
	}
	if _, err := svc.Set(ctx, SetInput{Scope: ScopeApp, BaseURL: str("https://ok")}); err != nil {
		t.Fatalf("valid set rejected: %v", err)
	}
}

// An app-scope save that carries a project context must validate that context
// before writing, so an unknown project never changes stored settings.
func TestSetAppWithUnknownProjectContextWritesNothing(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "claude-home")
	svc := New(func(string) (string, error) { return dir, nil }, func(_ context.Context, _ string) (string, error) {
		return "", errors.New("unknown project")
	}, nil)
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeApp, ProjectID: "ghost", BaseURL: str("https://gw.example")}); err == nil {
		t.Fatal("unknown project context accepted")
	}
	if _, err := os.Stat(filepath.Join(dir, "settings.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("settings file must not exist after a rejected context, err=%v", err)
	}
}

// The app-scope directory resolves the way a launch from the project's
// working directory would, so a relative CLAUDE_CONFIG_DIR reads and writes
// the same file on both paths.
func TestProjectContextAnchorsConfigDirResolution(t *testing.T) {
	workDir := t.TempDir()
	configDirs := make(map[string]string)
	svc := New(func(workingDir string) (string, error) {
		if configDirs[workingDir] == "" {
			configDirs[workingDir] = filepath.Join(t.TempDir(), "anchored")
		}
		return configDirs[workingDir], nil
	}, func(_ context.Context, _ string) (string, error) { return workDir, nil }, nil)
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeApp, ProjectID: "p1", BaseURL: str("https://gw.example")}); err != nil {
		t.Fatalf("set: %v", err)
	}
	if configDirs[workDir] == "" {
		t.Fatalf("app-scope write must anchor to the project's working dir, got %v", configDirs)
	}
	if _, ok := configDirs[""]; ok {
		t.Fatalf("project-context write must not anchor to the daemon cwd: %v", configDirs)
	}
	if env := readEnvMap(t, filepath.Join(configDirs[workDir], "settings.json")); env["ANTHROPIC_BASE_URL"] != "https://gw.example" {
		t.Fatalf("env=%v", env)
	}
}

func TestGetUnconfiguredScopesAreEmpty(t *testing.T) {
	svc := newTestService(t, t.TempDir())
	cfg, err := svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.App.BaseURL != "" || cfg.App.TokenSet || cfg.Project == nil || cfg.Project.TokenSet {
		t.Fatalf("config=%+v", cfg)
	}
	if cfg.Effective.Source != "" {
		t.Fatalf("effective=%+v", cfg.Effective)
	}
}

// Delivery is per file: a task runs with a delivered settings.json's URL but
// without an undelivered settings.local.json's overlay, even though the
// stored project view shows both.
func TestEffectiveFollowsPerFileDelivery(t *testing.T) {
	workDir := t.TempDir()
	claudeDir := filepath.Join(workDir, ".claude")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, "settings.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://main.example"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, "settings.local.json"), []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://local.example","ANTHROPIC_MODEL":"m1"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "claude-home")
	// Only the tracked settings.json is included and ignored; the local
	// credential file is not delivered.
	svc := New(func(string) (string, error) { return dir, nil }, func(_ context.Context, _ string) (string, error) {
		return workDir, nil
	}, func(_ string, rel string) bool { return rel == ".claude/settings.json" })
	cfg, err := svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.Project == nil || cfg.Project.BaseURL != "https://local.example" || cfg.Project.Model != "m1" {
		t.Fatalf("the stored view must show both files: %+v", cfg.Project)
	}
	if cfg.Effective.BaseURL != "https://main.example" || cfg.Effective.Model != "" {
		t.Fatalf("effective must follow the delivered file only: %+v", cfg.Effective)
	}
	if cfg.Effective.Source != "project" {
		t.Fatalf("source=%q, want the delivered project file", cfg.Effective.Source)
	}
}

// Clearing a key from a scope whose settings file does not exist yet is a
// no-op: the write must not create an empty settings file in the checkout.
func TestClearingMissingFileCreatesNothing(t *testing.T) {
	workDir := t.TempDir()
	svc := newTestService(t, workDir)
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeProject, ProjectID: "p1", Token: str("")}); err != nil {
		t.Fatalf("clear from a missing file: %v", err)
	}
	entries, err := os.ReadDir(filepath.Join(workDir, ".claude"))
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf(".claude must not be created, entries=%v err=%v", entries, err)
	}
}

func TestProbeValidatesInputs(t *testing.T) {
	svc := newTestService(t, t.TempDir())
	ctx := context.Background()
	if _, err := svc.Probe(ctx, "", "tok"); err == nil {
		t.Fatal("blank base URL accepted")
	}
	if _, err := svc.Probe(ctx, "https://gw.example", ""); err == nil {
		t.Fatal("blank token accepted")
	}
	if _, err := svc.Probe(ctx, "ftp://gw.example", "tok"); err == nil {
		t.Fatal("non-http scheme accepted")
	}
}

// Project tokens are credentials in a potentially shared checkout: they are
// written to — and removed from — the gitignored settings.local.json, never
// the tracked settings.json. An explicit token action also scrubs any
// hand-added or legacy token from the tracked file, so GET cannot keep
// reporting a token the checkout would publish on the next commit.
func TestProjectTokenStaysInIgnoredLocalFile(t *testing.T) {
	workDir := t.TempDir()
	svc := newTestService(t, workDir)
	claudeDir := filepath.Join(workDir, ".claude")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeDir, "settings.json"), []byte(`{"env":{"ANTHROPIC_AUTH_TOKEN":"legacy"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeProject, ProjectID: "p1", Token: str("tok")}); err != nil {
		t.Fatalf("set: %v", err)
	}
	local := readEnvMap(t, filepath.Join(claudeDir, "settings.local.json"))
	if local["ANTHROPIC_AUTH_TOKEN"] != "tok" {
		t.Fatalf("local=%v", local)
	}
	main := readEnvMap(t, filepath.Join(claudeDir, "settings.json"))
	if _, present := main["ANTHROPIC_AUTH_TOKEN"]; present {
		t.Fatalf("the tracked file must lose its token on a token action, got %v", main)
	}
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeProject, ProjectID: "p1", Token: str("")}); err != nil {
		t.Fatalf("clear: %v", err)
	}
	local = readEnvMap(t, filepath.Join(claudeDir, "settings.local.json"))
	if _, present := local["ANTHROPIC_AUTH_TOKEN"]; present {
		t.Fatalf("token must be deleted, got %v", local)
	}
	main = readEnvMap(t, filepath.Join(claudeDir, "settings.json"))
	if _, present := main["ANTHROPIC_AUTH_TOKEN"]; present {
		t.Fatalf("tracked file token must stay gone, got %v", main)
	}
	cfg, err := svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.Project.TokenSet {
		t.Fatalf("project=%+v, want tokenSet false after clearing", cfg.Project)
	}
}

// A project entry that cannot reach the worktrees tasks launch in is shown
// as stored, but is not reported as effective for the project.
func TestEffectiveDropsProjectWhenWorktreesCantReach(t *testing.T) {
	workDir := t.TempDir()
	dir := filepath.Join(t.TempDir(), "claude-home")
	svc := New(func(string) (string, error) { return dir, nil }, func(_ context.Context, _ string) (string, error) {
		return workDir, nil
	}, func(string, string) bool { return false })
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeApp, BaseURL: str("https://app.example")}); err != nil {
		t.Fatalf("set app: %v", err)
	}
	if _, err := svc.Set(context.Background(), SetInput{Scope: ScopeProject, ProjectID: "p1", BaseURL: str("https://proj.example")}); err != nil {
		t.Fatalf("set project: %v", err)
	}
	cfg, err := svc.Get(context.Background(), "p1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.Project == nil || cfg.Project.BaseURL != "https://proj.example" {
		t.Fatalf("the stored project entry must still be reported: %+v", cfg.Project)
	}
	if cfg.Effective.BaseURL != "https://app.example" || cfg.Effective.Source != "app" {
		t.Fatalf("effective must reflect the reachable scope only: %+v", cfg.Effective)
	}
}

// An unrelated boolean under "env" must not discard the string gateway keys.
func TestReadToleratesNonStringEnvValues(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(path, []byte(`{"env":{"ANTHROPIC_BASE_URL":"https://gw.example","OTHER":42}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	svc := New(func(string) (string, error) { return dir, nil }, func(_ context.Context, _ string) (string, error) { return "", nil }, nil)
	cfg, err := svc.Get(context.Background(), "")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if cfg.App.BaseURL != "https://gw.example" {
		t.Fatalf("app=%+v", cfg.App)
	}
}
