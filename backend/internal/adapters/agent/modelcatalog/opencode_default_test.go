package modelcatalog

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func modelJSON(model string) string { return `{"model": "` + model + `"}` }

// openCodeFixture is a git repository with the session working directory at
// repo/pkg and a global config selecting "global/a".
func newOpenCodeFixture(t *testing.T) (repo gitRepo, pkg string) {
	t.Helper()
	home := isolateHome(t)
	repo = newGitRepo(t)
	pkg = filepath.Join(repo.dir, "pkg")
	if err := os.MkdirAll(pkg, 0o755); err != nil {
		t.Fatal(err)
	}
	writeConfig(t, filepath.Join(home, ".config", "opencode", "opencode.json"), modelJSON("global/a"))
	return repo, pkg
}

func TestOpenCodeV1DefaultUsesUserConfigOnly(t *testing.T) {
	for _, file := range []string{"opencode.json", "pkg/opencode.jsonc", ".opencode/opencode.json", "pkg/.opencode/opencode.jsonc"} {
		t.Run(file, func(t *testing.T) {
			repo, pkg := newOpenCodeFixture(t)
			if got := configuredDefaultModel("opencode", pkg, nil); got != "global/a" {
				t.Fatalf("global only = %q, want global/a", got)
			}
			// Any repository project config may differ in the launch worktree.
			writeConfig(t, filepath.Join(repo.dir, filepath.FromSlash(file)), modelJSON("repo/c"))
			if got := configuredDefaultModel("opencode", pkg, nil); got != "" {
				t.Errorf("repository config %s = %q, want unresolved", file, got)
			}
			// Inline content and managed config outrank every project file.
			if got := configuredDefaultModel("opencode", pkg, map[string]string{"OPENCODE_CONFIG_CONTENT": modelJSON("inline/e")}); got != "inline/e" {
				t.Errorf("OPENCODE_CONFIG_CONTENT = %q, want inline/e", got)
			}
		})
	}
}

// v2 also reads the launch worktree's ancestors above its git root (e.g.
// <AO_DATA_DIR>/opencode.json), which discovery cannot see, so only layers
// that outrank project config are trusted.
func TestOpenCodeV2DefaultTrustsOnlyLayersAboveProjectConfig(t *testing.T) {
	_, pkg := newOpenCodeFixture(t)
	if got := configuredDefaultModel("opencode-v2", pkg, nil); got != "" {
		t.Errorf("v2 global model = %q, want unresolved", got)
	}
	if got := configuredDefaultModel("opencode-v2", pkg, map[string]string{"OPENCODE_CONFIG_CONTENT": modelJSON("inline/e")}); got != "inline/e" {
		t.Errorf("v2 OPENCODE_CONFIG_CONTENT = %q, want inline/e", got)
	}
	managed := t.TempDir()
	openCodeManagedConfigDirs = func() []string { return []string{managed} }
	writeConfig(t, filepath.Join(managed, "opencode.json"), modelJSON("managed/f"))
	if got := configuredDefaultModel("opencode-v2", pkg, map[string]string{"OPENCODE_CONFIG_CONTENT": modelJSON("inline/e")}); got != "managed/f" {
		t.Errorf("v2 managed config = %q, want managed/f", got)
	}
}

func TestOpenCodeDefaultLeavesUncertainWinnersUnresolved(t *testing.T) {
	_, pkg := newOpenCodeFixture(t)

	// AO replaces OPENCODE_CONFIG at TUI launch but keeps it for ACP.
	custom := filepath.Join(t.TempDir(), "custom.json")
	writeConfig(t, custom, modelJSON("custom/g"))
	if got := configuredDefaultModel("opencode", pkg, map[string]string{"OPENCODE_CONFIG": custom}); got != "" {
		t.Errorf("winning OPENCODE_CONFIG = %q, want unresolved", got)
	}

	configDir := t.TempDir()
	writeConfig(t, filepath.Join(configDir, "opencode.json"), modelJSON("dir/h"))
	if got := configuredDefaultModel("opencode", pkg, map[string]string{"OPENCODE_CONFIG_DIR": configDir}); got != "" {
		t.Errorf("OPENCODE_CONFIG_DIR model = %q, want unresolved", got)
	}

	// Sibling global files that disagree have no documented merge order.
	home, _ := os.UserHomeDir()
	writeConfig(t, filepath.Join(home, ".config", "opencode", "opencode.jsonc"), modelJSON("global/other"))
	if got := configuredDefaultModel("opencode", pkg, nil); got != "" {
		t.Errorf("conflicting global configs = %q, want unresolved", got)
	}
}

func TestOpenCodeDefaultWithoutGitRootIsUnresolved(t *testing.T) {
	home := isolateHome(t)
	writeConfig(t, filepath.Join(home, ".config", "opencode", "opencode.json"), modelJSON("global/a"))
	workDir := t.TempDir()
	for _, agentID := range []string{"opencode", "opencode-v2"} {
		if got := configuredDefaultModel(agentID, workDir, nil); got != "" {
			t.Errorf("%s without a git root = %q, want unresolved", agentID, got)
		}
	}
}

func providerModelsJSON(models ...string) string {
	entries := make([]string, 0, len(models))
	for _, model := range models {
		entries = append(entries, `"`+model+`": {}`)
	}
	return `{"model": "custom/a", "provider": {"custom": {"options": {"apiKey": "sk-secret"}, "models": {` + strings.Join(entries, ", ") + `}}}}`
}

// Adding or removing a provider's model leaves the default unchanged, but ACP
// discovery lists it, so the catalog must be rediscovered.
func TestOpenCodeFingerprintTracksModelDefinitionsWithUnchangedDefault(t *testing.T) {
	for _, agentID := range []string{"opencode", "opencode-v2"} {
		t.Run(agentID, func(t *testing.T) {
			home := isolateHome(t)
			workDir := t.TempDir()
			global := filepath.Join(home, ".config", "opencode", "opencode.json")
			writeConfig(t, global, providerModelsJSON("a"))
			before := CatalogFingerprint(context.Background(), agentID, "", workDir, nil)
			if again := CatalogFingerprint(context.Background(), agentID, "", workDir, nil); again != before {
				t.Fatalf("unchanged config fingerprint = %q, then %q", before, again)
			}
			if strings.Contains(before, "sk-secret") || strings.Contains(before, "custom") {
				t.Fatalf("fingerprint %q exposes config contents", before)
			}

			writeConfig(t, global, providerModelsJSON("a", "b"))
			added := CatalogFingerprint(context.Background(), agentID, "", workDir, nil)
			if added == before {
				t.Fatal("adding a model under the same default kept the fingerprint")
			}
			writeConfig(t, global, providerModelsJSON("a"))
			if removed := CatalogFingerprint(context.Background(), agentID, "", workDir, nil); removed != before {
				t.Fatalf("removing the model = %q, want the original %q", removed, before)
			}
		})
	}
}

// Every override layer the probe reads can define models.
func TestOpenCodeFingerprintTracksOverrideLayers(t *testing.T) {
	for _, agentID := range []string{"opencode", "opencode-v2"} {
		t.Run(agentID, func(t *testing.T) {
			home := isolateHome(t)
			workDir := t.TempDir()
			custom := filepath.Join(t.TempDir(), "custom.json")
			configDir := t.TempDir()
			managed := t.TempDir()
			openCodeManagedConfigDirs = func() []string { return []string{managed} }
			env := map[string]string{"OPENCODE_CONFIG": custom, "OPENCODE_CONFIG_DIR": configDir}
			for _, path := range []string{
				filepath.Join(home, ".config", "opencode", "config.json"),
				filepath.Join(home, ".opencode", "opencode.jsonc"),
				custom,
				filepath.Join(configDir, "opencode.json"),
				filepath.Join(managed, "opencode.jsonc"),
			} {
				before := CatalogFingerprint(context.Background(), agentID, "", workDir, env)
				writeConfig(t, path, providerModelsJSON("a"))
				if after := CatalogFingerprint(context.Background(), agentID, "", workDir, env); after == before {
					t.Errorf("editing %s kept the fingerprint", path)
				}
			}
			before := CatalogFingerprint(context.Background(), agentID, "", workDir, env)
			env["OPENCODE_CONFIG_CONTENT"] = providerModelsJSON("a", "b")
			if after := CatalogFingerprint(context.Background(), agentID, "", workDir, env); after == before {
				t.Error("inline OPENCODE_CONFIG_CONTENT kept the fingerprint")
			}
		})
	}
}

// Discovery runs in one directory: v1 reads project config up to its git root,
// v2 continues to the filesystem root. Directories outside that search do not
// affect the catalog.
func TestOpenCodeFingerprintStampsProjectLayersForTheDiscoveryDirectory(t *testing.T) {
	isolateHome(t)
	repo := newGitRepo(t)
	workDir := filepath.Join(repo.dir, "pkg")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		path   string
		v1, v2 bool
	}{
		{filepath.Join(workDir, "opencode.json"), true, true},
		{filepath.Join(workDir, ".opencode", "opencode.jsonc"), true, true},
		{filepath.Join(repo.dir, "opencode.jsonc"), true, true},
		{filepath.Join(repo.dir, ".opencode", "opencode.json"), true, true},
		{filepath.Join(filepath.Dir(repo.dir), "opencode.json"), false, true},
		{filepath.Join(workDir, "nested", "opencode.json"), false, false},
		{filepath.Join(t.TempDir(), "opencode.json"), false, false},
	}
	for _, tc := range cases {
		for agentID, want := range map[string]bool{"opencode": tc.v1, "opencode-v2": tc.v2} {
			before := CatalogFingerprint(context.Background(), agentID, "", workDir, nil)
			writeConfig(t, tc.path, providerModelsJSON("a"))
			changed := CatalogFingerprint(context.Background(), agentID, "", workDir, nil) != before
			if err := os.Remove(tc.path); err != nil {
				t.Fatal(err)
			}
			if changed != want {
				t.Errorf("%s: editing %s changed fingerprint = %v, want %v", agentID, tc.path, changed, want)
			}
		}
	}
}

// Outside a repository v1 has no git root to stop at and searches upward too.
func TestOpenCodeV1FingerprintWithoutGitRootReadsAncestors(t *testing.T) {
	isolateHome(t)
	parent := t.TempDir()
	workDir := filepath.Join(parent, "model-discovery")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}
	before := CatalogFingerprint(context.Background(), "opencode", "", workDir, nil)
	writeConfig(t, filepath.Join(parent, "opencode.json"), providerModelsJSON("a"))
	if after := CatalogFingerprint(context.Background(), "opencode", "", workDir, nil); after == before {
		t.Error("v1 ignored an ancestor config outside a repository")
	}
}

func TestOpenCodeFingerprintTracksDaemonInlineConfigOnlyForV2(t *testing.T) {
	const key = "OPENCODE_CONFIG_CONTENT"
	for agentID, want := range map[string]bool{"opencode": false, "opencode-v2": true} {
		t.Run(agentID, func(t *testing.T) {
			isolateHome(t)
			workDir := t.TempDir()
			t.Setenv(key, providerModelsJSON("a"))
			before := CatalogFingerprint(context.Background(), agentID, "", workDir, nil)
			override := map[string]string{key: ""}
			overridden := CatalogFingerprint(context.Background(), agentID, "", workDir, override)
			t.Setenv(key, providerModelsJSON("a", "b"))
			if changed := CatalogFingerprint(context.Background(), agentID, "", workDir, nil) != before; changed != want {
				t.Errorf("daemon inline config changed fingerprint = %v, want %v", changed, want)
			}
			if CatalogFingerprint(context.Background(), agentID, "", workDir, override) != overridden {
				t.Error("daemon inline config outranked the request's own value")
			}
		})
	}
}
