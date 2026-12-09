package registry

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestOpenCodeMajorsAreIndependentlySelectable(t *testing.T) {
	reg, err := Build()
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"opencode", "opencode-v2"} {
		adapter, ok := reg.Get(id)
		if !ok {
			t.Fatalf("%s is not registered", id)
		}
		if _, ok := adapter.(ports.Agent); !ok {
			t.Fatalf("%s does not implement Agent", id)
		}
		if _, ok := adapter.(ports.AgentAuthChecker); !ok {
			t.Fatalf("%s does not report authentication", id)
		}
		if _, ok := adapter.(ports.AgentBinaryResolver); !ok {
			t.Fatalf("%s does not expose its major-aware binary resolver", id)
		}
	}
}

// TestGetAgentHooksFootprintIsGitignored enforces a contract every shipped
// (and future) adapter must hold: any file GetAgentHooks writes into a session
// worktree must be covered by a sibling AO-managed self-ignoring .gitignore
// (hookutil.EnsureWorkspaceGitignore). Hook files are untracked, and
// `git worktree remove` (without --force) refuses on any untracked file — an
// uncovered hook file makes every one of that adapter's session workspaces
// permanently undeletable (kill/cleanup can never free them).
func TestGetAgentHooksFootprintIsGitignored(t *testing.T) {
	for _, ha := range Harnessed() {
		t.Run(string(ha.Harness), func(t *testing.T) {
			ws := t.TempDir()
			if ha.Harness == "autohand" {
				t.Setenv("AUTOHAND_CONFIG", filepath.Join(t.TempDir(), "config.json"))
			}
			cfg := ports.WorkspaceHookConfig{
				SessionID:     "proj-1",
				WorkspacePath: ws,
				DataDir:       t.TempDir(),
			}
			if ha.Harness == "kimi" {
				cfg.Env = map[string]string{"KIMI_CODE_HOME": filepath.Join(cfg.DataDir, "kimi")}
			}
			if ha.Harness == "hermes" {
				cfg.Env = map[string]string{"HERMES_HOME": t.TempDir()}
			}
			ensureAgentBinary(t, string(ha.Harness))
			if err := ha.Agent.GetAgentHooks(context.Background(), cfg); err != nil {
				t.Fatalf("GetAgentHooks: %v", err)
			}
			files := workspaceFiles(t, ws)
			for _, rel := range files {
				gitignorePath := filepath.Join(ws, filepath.Dir(rel), ".gitignore")
				data, err := os.ReadFile(gitignorePath) //nolint:gosec // test-owned temp dir
				if err != nil {
					t.Errorf("hook file %q has no sibling .gitignore (%v); it will keep the session worktree permanently dirty", rel, err)
					continue
				}
				content := string(data)
				if !strings.Contains(content, hookutil.GitignoreSentinel) {
					t.Errorf(".gitignore next to %q is not AO-managed (missing sentinel)", rel)
					continue
				}
				if entry := "/" + filepath.Base(rel); !hasLine(content, entry) {
					t.Errorf(".gitignore next to %q does not list %q", rel, entry)
				}
			}
		})
	}
}

func TestEveryHarnessReportsAuthStatus(t *testing.T) {
	for _, ha := range Harnessed() {
		if _, ok := ha.Agent.(ports.AgentAuthChecker); !ok {
			t.Errorf("%s does not implement ports.AgentAuthChecker", ha.Harness)
		}
	}
}

func TestHarnessedExcludesFakeHarness(t *testing.T) {
	for _, ha := range Harnessed() {
		if ha.Harness == domain.HarnessFake {
			t.Fatal("fake harness must not be returned as a shipped selectable agent")
		}
	}
}

func TestEveryProductionHarnessReportsModelOrModeConfig(t *testing.T) {
	for _, ha := range Harnessed() {
		t.Run(string(ha.Harness), func(t *testing.T) {
			spec, err := ha.Agent.GetConfigSpec(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			for _, field := range spec.Fields {
				if field.Key == "model" || field.Key == "mode" {
					return
				}
			}
			t.Fatalf("%s exposes neither model nor mode configuration: %#v", ha.Harness, spec.Fields)
		})
	}
}

// workspaceFiles returns every regular file under root, relative to root.
func workspaceFiles(t *testing.T, root string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type().IsRegular() {
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			files = append(files, rel)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk workspace: %v", err)
	}
	return files
}

func ensureAgentBinary(t *testing.T, name string) {
	t.Helper()
	dir := t.TempDir()
	binPath := filepath.Join(dir, name)
	version := "0.80.6"
	if name == "omp" {
		version = "17.1.0"
	}
	if name == "codewhale" {
		version = "0.10.0"
	}
	script := "#!/usr/bin/env sh\nif [ \"${1:-}\" = \"--version\" ]; then\n  echo \"" + name + " " + version + "\"\nfi\nexit 0\n"
	if err := os.WriteFile(binPath, []byte(script), 0755); err != nil {
		t.Fatalf("write fake agent binary %q: %v", binPath, err)
	}

	old := os.Getenv("PATH")
	t.Setenv("PATH", dir+string(os.PathListSeparator)+old)
}

func hasLine(content, line string) bool {
	for _, l := range strings.Split(content, "\n") {
		if strings.TrimSpace(l) == line {
			return true
		}
	}
	return false
}

// TestEveryKnownHarnessIsRegisteredAndSelectable replaces one copy-pasted test
// per harness: every non-fake harness in domain.AllHarnesses must resolve in the
// registry under its own manifest ID, implement Agent, and be listed by Harnessed.
func TestEveryKnownHarnessIsRegisteredAndSelectable(t *testing.T) {
	reg, err := Build()
	if err != nil {
		t.Fatal(err)
	}
	harnessed := map[domain.AgentHarness]bool{}
	for _, item := range Harnessed() {
		harnessed[item.Harness] = true
	}
	for _, h := range domain.AllHarnesses {
		if h == domain.HarnessFake {
			continue
		}
		t.Run(string(h), func(t *testing.T) {
			if !h.IsKnown() {
				t.Fatalf("%s is in AllHarnesses but not selectable", h)
			}
			adapter, ok := reg.Get(string(h))
			if !ok {
				t.Fatalf("registry does not contain %s", h)
			}
			if m := adapter.Manifest(); m.ID != string(h) || m.Name == "" {
				t.Fatalf("manifest = (%q, %q); want ID %q and a display name", m.ID, m.Name, h)
			}
			if _, ok := adapter.(ports.Agent); !ok {
				t.Fatalf("%s does not implement Agent", h)
			}
			if !harnessed[h] {
				t.Fatalf("Harnessed does not contain %s", h)
			}
		})
	}
}
