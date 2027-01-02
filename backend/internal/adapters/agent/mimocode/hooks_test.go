package mimocode

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestBrowserServerUsesOnlyMiMoTerminalEnvironment(t *testing.T) {
	const key = "MIMOCODE_CONFIG_CONTENT"
	t.Setenv(key, "")
	cfg := ports.WorkspaceHookConfig{
		WorkspacePath: t.TempDir(), SessionID: "mimo-1", BrowserRunCommand: "/test bin/ao",
		Env: map[string]string{"AO_BROWSER_CAPABILITY": "sensitive"},
	}
	for _, tc := range []struct {
		chat           bool
		existing, want string
	}{
		{true, "", ""},
		{false, "custom-settings", "custom-settings"},
		{false, "", `{"mcp":{"ao":{"type":"local","command":["/test bin/ao","mcp","--browser-run-only"],"timeout":630000}}}`},
	} {
		cfg.ChatMode, cfg.Env[key] = tc.chat, tc.existing
		if err := New().GetAgentHooks(context.Background(), cfg); err != nil {
			t.Fatal(err)
		}
		if cfg.Env[key] != tc.want {
			t.Errorf("wrong inline MiMo settings for chat=%t, existing=%t", tc.chat, tc.existing != "")
		}
	}
}

func TestGetAgentHooksInstallsOwnedHookAgentAndSkill(t *testing.T) {
	workspace := t.TempDir()
	cfg := ports.WorkspaceHookConfig{
		WorkspacePath: workspace, SessionID: "sess/1", SystemPrompt: "Follow AO instructions.",
		Config: ports.AgentConfig{Permissions: ports.PermissionModeAcceptEdits},
	}
	p := New()
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatalf("second install is not idempotent: %v", err)
	}

	for path, markers := range map[string][]string{
		mimoHookPath(workspace):            {mimoHookSentinel, `"mimo-code"`, `"permission.ask"`, `case "question.asked":`, `case "session.created":`},
		mimoAgentPath(workspace, "sess/1"): {mimoAgentSentinel, "mode: primary", "edit: allow", "Follow AO instructions."},
		filepath.Join(workspace, ".mimocode", "skills", "using-ao", "SKILL.md"):   {"using-ao"},
		filepath.Join(workspace, ".mimocode", "skills", "bug-triage", "SKILL.md"): {"bug-triage"},
	} {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		for _, marker := range markers {
			if !strings.Contains(string(data), marker) {
				t.Errorf("%s missing %q", path, marker)
			}
		}
	}
	installed, err := p.AreHooksInstalled(context.Background(), workspace)
	if err != nil || !installed {
		t.Fatalf("AreHooksInstalled = (%v, %v), want true", installed, err)
	}
}

func TestGetAgentHooksPreservesForeignOwnedPath(t *testing.T) {
	workspace := t.TempDir()
	path := filepath.Join(workspace, ".mimocode", "hooks", "ao-activity.ts")
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("export default {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err == nil {
		t.Fatal("GetAgentHooks overwrote a foreign hook")
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "export default {}\n" {
		t.Fatalf("foreign hook changed: %q, %v", data, err)
	}
}

func TestUninstallHooksRemovesOnlyOwnedArtifacts(t *testing.T) {
	workspace := t.TempDir()
	p := New()
	cfg := ports.WorkspaceHookConfig{WorkspacePath: workspace, SessionID: "sess-1", SystemPrompt: "AO rules"}
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	foreign := filepath.Join(workspace, ".mimocode", "hooks", "user.ts")
	if err := os.WriteFile(foreign, []byte("export default {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := p.UninstallHooks(context.Background(), workspace); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(foreign); err != nil {
		t.Fatalf("foreign hook removed: %v", err)
	}
	if _, err := os.Stat(mimoHookPath(workspace)); !os.IsNotExist(err) {
		t.Fatalf("AO hook remains: %v", err)
	}
	if _, err := os.Stat(mimoAgentPath(workspace, "sess-1")); !os.IsNotExist(err) {
		t.Fatalf("AO agent remains: %v", err)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".mimocode", "skills", "bug-triage")); !os.IsNotExist(err) {
		t.Fatalf("AO bug-triage skill remains: %v", err)
	}
}

func TestMimoAgentAllowsEveryPermissionForBypass(t *testing.T) {
	// Bypass goes through the agent file: the CLI flag stops at a consent screen
	// on every terminal launch.
	for _, mode := range []ports.PermissionMode{ports.PermissionModeAuto, ports.PermissionModeBypassPermissions} {
		if got := mimoAgentPermission(mode); got != "permission:\n  \"*\": allow\n" {
			t.Fatalf("%s permission = %q, want every permission allowed", mode, got)
		}
		if !usesAOAgent(mode, "", "") {
			t.Fatalf("%s does not select AO's agent file", mode)
		}
	}
	if got := mimoAgentPermission(ports.PermissionModeDefault); got != "" || usesAOAgent(ports.PermissionModeDefault, "", "") {
		t.Fatalf("default mode permission = %q, want none", got)
	}
}
