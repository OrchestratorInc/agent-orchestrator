package tau

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func fixturePlugin() *Plugin {
	return &Plugin{resolvedBinary: "/test/tau", run: func(context.Context, string, map[string]string, ...string) ([]byte, error) {
		return []byte("tau 0.4.7\n"), nil
	}}
}

func TestLaunchKeepsTasksOutOfArgv(t *testing.T) {
	for _, prompt := range []string{"sessions", "setup", "--version", "first\nsecond"} {
		t.Run(prompt, func(t *testing.T) {
			p := fixturePlugin()
			cfg := ports.LaunchConfig{WorkspacePath: t.TempDir(), Prompt: prompt, Permissions: ports.PermissionModeBypassPermissions}
			cmd, err := p.GetLaunchCommand(context.Background(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			for _, arg := range cmd {
				if arg == "--no-extensions" {
					t.Fatal("launch suppressed native user/project extension instructions")
				}
				if arg == prompt {
					t.Fatalf("task escaped into argv: %#v", cmd)
				}
			}
			if cmd[len(cmd)-1] != "--new-session" {
				t.Fatalf("fresh launch can reuse a default session: %#v", cmd)
			}
			strategy, _ := p.GetPromptDeliveryStrategy(context.Background(), cfg)
			if strategy != ports.PromptDeliveryAfterStart || !p.FirstSignalProvesInputReady() {
				t.Fatal("task must wait for native mounted TUI readiness")
			}
			hints, err := p.PromptReadinessHints(context.Background(), cfg)
			if err != nil || !hints.RequireReady || !hints.RequireCurrentLaunchSignal {
				t.Fatalf("prompt readiness hints = %#v, %v; want required current-launch readiness", hints, err)
			}
		})
	}
}

// TestLaunchIgnoresPermissionMode pins Pi-style handling: Tau has no approval
// policy, so every mode launches with the same argv and no permission flag.
func TestLaunchIgnoresPermissionMode(t *testing.T) {
	workspace := t.TempDir()
	want, err := fixturePlugin().GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: workspace, Permissions: ports.PermissionModeBypassPermissions})
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []ports.PermissionMode{"", ports.PermissionModeDefault, ports.PermissionModeAcceptEdits, ports.PermissionModeAuto, "unknown"} {
		got, err := fixturePlugin().GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: workspace, Permissions: mode})
		if err != nil {
			t.Fatalf("permissions %q rejected: %v", mode, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("permissions %q argv = %#v, want %#v", mode, got, want)
		}
	}
}

func TestRestoreUsesExactNativeIDAndReappliesPrivateInstructions(t *testing.T) {
	work := t.TempDir()
	instructions := filepath.Join(t.TempDir(), "standing.txt")
	if err := os.WriteFile(instructions, []byte("private token"), 0600); err != nil {
		t.Fatal(err)
	}
	id := "8bc1a3fbba2142bcb406fe4a4b6fe21b"
	cfg := ports.RestoreConfig{Session: ports.SessionRef{WorkspacePath: work, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: id}}, Permissions: ports.PermissionModeBypassPermissions, SystemPromptFile: instructions, Config: ports.AgentConfig{Model: "openrouter/vendor/model"}}
	p := fixtureRestorePlugin(t, id, work)
	cfg.BrowserRunCommand = filepath.Join(work, "ao")
	cfg.DataDir, cfg.Session.ID = t.TempDir(), "mer-1"
	cmd, ok, err := p.GetRestoreCommand(context.Background(), cfg)
	if err != nil || !ok {
		t.Fatalf("restore = %#v, %v, %v", cmd, ok, err)
	}
	want := []string{"/test/tau", "--cwd", work, "--approve", "--extension", extensionPath(work), "--append-system-prompt", instructions, "--provider", "openrouter", "--model", "vendor/model", "--extension", filepath.Join(cfg.DataDir, "prompts", "mer-1", "browser_run.py"), "--session", id}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("argv = %#v, want %#v", cmd, want)
	}
	for _, invalid := range []string{"latest", "default", "../escape", "--help", "short"} {
		cfg.Session.Metadata[ports.MetadataKeyAgentSessionID] = invalid
		if _, _, err := fixturePlugin().GetRestoreCommand(context.Background(), cfg); err == nil {
			t.Fatalf("accepted invalid ID %q", invalid)
		}
	}
	cfg.Session.Metadata[ports.MetadataKeyAgentSessionID] = ""
	if _, ok, err := fixturePlugin().GetRestoreCommand(context.Background(), cfg); err != nil || ok {
		t.Fatalf("missing ID = %v, %v", ok, err)
	}
}

func TestVersionGateRejectsUninspectedBinary(t *testing.T) {
	p := fixturePlugin()
	p.run = func(context.Context, string, map[string]string, ...string) ([]byte, error) {
		return []byte("tau 0.3.0"), nil
	}
	_, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeBypassPermissions})
	if err == nil || !strings.Contains(err.Error(), MinimumVersion) {
		t.Fatalf("version gate = %v", err)
	}
}

func TestCheckVersionAcceptsMinimumAndNewer(t *testing.T) {
	for _, output := range []string{"tau 0.4.7\n", "tau 0.4.8\n", "tau 0.5.0\n", "tau 1.0.0\n", "tau 0.4.10\n"} {
		if err := CheckVersion(output); err != nil {
			t.Fatalf("CheckVersion(%q) = %v, want accepted", output, err)
		}
	}
	for _, output := range []string{"tau 0.4.6\n", "tau 0.3.9\n", "tau 0.4\n", "0.4.8\n", ""} {
		if err := CheckVersion(output); err == nil {
			t.Fatalf("CheckVersion(%q) accepted, want rejected", output)
		}
	}
}

func TestSharedWorkspaceInstructionsStaySessionScoped(t *testing.T) {
	workspace := t.TempDir()
	file := filepath.Join(t.TempDir(), "system.md")
	if err := os.WriteFile(file, []byte("core-owned instructions"), 0o600); err != nil {
		t.Fatal(err)
	}
	p := fixturePlugin()
	launch := ports.LaunchConfig{WorkspacePath: workspace, SystemPrompt: "inline copy", SystemPromptFile: file, Permissions: ports.PermissionModeBypassPermissions}
	argv, err := p.GetLaunchCommand(context.Background(), launch)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(argv, "\n"), "--append-system-prompt\n"+file) {
		t.Fatalf("ignored core-owned session file: %#v", argv)
	}
	if _, err := os.Stat(filepath.Join(workspace, ".tau")); !os.IsNotExist(err) {
		t.Fatalf("created an unnecessary workspace copy: %v", err)
	}
	paths := make([]string, 0, 2)
	for _, prompt := range []string{"controller instructions", "worker instructions"} {
		launch.SystemPromptFile, launch.SystemPrompt = "", prompt
		argv, err := p.GetLaunchCommand(context.Background(), launch)
		if err != nil {
			t.Fatal(err)
		}
		for i, arg := range argv {
			if arg == "--append-system-prompt" {
				paths = append(paths, argv[i+1])
			}
		}
	}
	if len(paths) != 2 || paths[0] == paths[1] {
		t.Fatalf("shared-workspace prompts collide: %#v", paths)
	}
	for i, prompt := range []string{"controller instructions", "worker instructions"} {
		data, err := os.ReadFile(paths[i])
		if err != nil || !strings.HasSuffix(string(data), prompt) {
			t.Fatalf("session instructions were overwritten: %q, %v", data, err)
		}
	}
}

func TestManagedHooksPreserveUserFiles(t *testing.T) {
	work := t.TempDir()
	cfg := ports.WorkspaceHookConfig{WorkspacePath: work}
	p := fixturePlugin()
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(extensionPath(work))
	if err != nil || !strings.Contains(string(data), "agent_settled") || !strings.Contains(string(data), "session_start") {
		t.Fatalf("hooks = %s, %v", data, err)
	}
	if err := os.WriteFile(extensionPath(work), []byte("user extension"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := p.GetAgentHooks(context.Background(), cfg); err == nil {
		t.Fatal("overwrote user extension")
	}
}

func TestLaunchKeepsAllManagedFilesIgnored(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is required to verify workspace cleanliness")
	}
	work := t.TempDir()
	if out, err := exec.Command("git", "-C", work, "init", "--quiet").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	p := fixturePlugin()
	if err := p.GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: work}); err != nil {
		t.Fatal(err)
	}
	if _, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: work, SystemPrompt: "private standing instructions", Permissions: ports.PermissionModeBypassPermissions}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(work, ".tau", "__pycache__"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"__pycache__/ao_activity.pyc", "user.txt"} {
		if err := os.WriteFile(filepath.Join(work, ".tau", name), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	out, err := exec.Command("git", "-C", work, "status", "--porcelain", "--untracked-files=all").CombinedOutput()
	if err != nil {
		t.Fatalf("git status: %v: %s", err, out)
	}
	if string(out) != "?? .tau/user.txt\n" {
		t.Fatalf("AO artifacts must stay ignored while user files remain visible: %s", out)
	}
}

func TestCancellationAndContexts(t *testing.T) {
	p := fixturePlugin()
	if p.InterruptInput() != "\x1b" {
		t.Fatal("Tau requires Escape rather than Ctrl+C")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := p.GetLaunchCommand(ctx, ports.LaunchConfig{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("launch cancellation = %v", err)
	}
	if err := p.GetAgentHooks(ctx, ports.WorkspaceHookConfig{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("hooks cancellation = %v", err)
	}
}

func TestToolRestrictionsAreRejectedOnLaunchAndRestore(t *testing.T) {
	for _, tc := range []struct {
		name            string
		allowed, denied []string
	}{
		{name: "allow", allowed: []string{"Read"}},
		{name: "deny", denied: []string{"Bash"}},
		{name: "both", allowed: []string{"Read"}, denied: []string{"Bash"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := fixturePlugin()
			p.run = func(context.Context, string, map[string]string, ...string) ([]byte, error) {
				t.Fatal("unsupported policy reached provider probe")
				return nil, nil
			}
			workspace := t.TempDir()
			_, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: workspace, Permissions: ports.PermissionModeBypassPermissions, AllowedTools: tc.allowed, DisallowedTools: tc.denied})
			if err == nil || !strings.Contains(err.Error(), "tool allow/deny restrictions") {
				t.Fatalf("launch restriction error = %v", err)
			}
			_, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: ports.SessionRef{WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "8bc1a3fbba2142bcb406fe4a4b6fe21b"}}, Permissions: ports.PermissionModeBypassPermissions, AllowedTools: tc.allowed, DisallowedTools: tc.denied})
			if ok || err == nil || !strings.Contains(err.Error(), "tool allow/deny restrictions") {
				t.Fatalf("restore restriction = %v, %v", ok, err)
			}
		})
	}
}

func fixtureRestorePlugin(t *testing.T, id, workspace string) *Plugin {
	t.Helper()
	home := t.TempDir()
	t.Setenv("TAU_HOME", home)
	writeNativeHistoryFixture(t, home, id, workspace)
	p := fixturePlugin()
	p.run = func(_ context.Context, _ string, _ map[string]string, args ...string) ([]byte, error) {
		if len(args) == 1 && args[0] == "sessions" {
			return []byte(id + "\tUntitled\tmodel\t" + workspace + "\n"), nil
		}
		return []byte("tau 0.4.7\n"), nil
	}
	return p
}

func writeNativeHistoryFixture(t *testing.T, home, id, workspace string) {
	t.Helper()
	dir := filepath.Join(home, "sessions", "project")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	history := filepath.Join(dir, id+".jsonl")
	header, _ := json.Marshal(map[string]string{"type": "session_info", "cwd": workspace})
	if err := os.WriteFile(history, append(header, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	row, _ := json.Marshal(map[string]string{"id": id, "path": history, "cwd": workspace})
	if err := os.WriteFile(filepath.Join(dir, "index.jsonl"), append(row, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestRestoreRejectsMissingOrMismatchedWorkspace(t *testing.T) {
	const id = "8bc1a3fbba2142bcb406fe4a4b6fe21b"
	workspace := t.TempDir()
	for _, tc := range []struct{ name, nativeID, nativeWorkspace string }{
		{"missing ID", "different", workspace},
		{"different directory", id, t.TempDir()},
		{"missing directory", id, filepath.Join(t.TempDir(), "gone")},
		{"relative directory", id, "relative"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := fixtureRestorePlugin(t, tc.nativeID, tc.nativeWorkspace)
			_, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: ports.SessionRef{WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: id}}, Permissions: ports.PermissionModeBypassPermissions})
			if err == nil || ok {
				t.Fatalf("restore accepted unowned workspace: %v, %v", ok, err)
			}
		})
	}
}

func TestRestoreAcceptsSymlinkToSameDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks may require elevated privileges")
	}
	const id = "8bc1a3fbba2142bcb406fe4a4b6fe21b"
	workspace := t.TempDir()
	alias := filepath.Join(t.TempDir(), "workspace-link")
	if err := os.Symlink(workspace, alias); err != nil {
		t.Fatal(err)
	}
	p := fixtureRestorePlugin(t, id, alias)
	_, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: ports.SessionRef{WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: id}}, Permissions: ports.PermissionModeBypassPermissions})
	if err != nil || !ok {
		t.Fatalf("same workspace alias rejected: %v, %v", ok, err)
	}
}

func TestNativeProbesUseSessionEnvironment(t *testing.T) {
	const id = "8bc1a3fbba2142bcb406fe4a4b6fe21b"
	workspace := t.TempDir()
	nativeHome := t.TempDir()
	t.Setenv("TAU_HOME", t.TempDir()) // A different global profile must not satisfy restore.
	writeNativeHistoryFixture(t, nativeHome, id, workspace)
	env := map[string]string{"TAU_HOME": nativeHome}
	p := fixturePlugin()
	p.run = func(_ context.Context, _ string, got map[string]string, args ...string) ([]byte, error) {
		if got["TAU_HOME"] != nativeHome {
			t.Fatalf("probe ignored session environment: %#v", got)
		}
		if len(args) == 1 && args[0] == "sessions" {
			return []byte(id + "\tUntitled\tmodel\t" + workspace + "\n"), nil
		}
		return []byte("tau 0.4.7\n"), nil
	}
	if _, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{Env: env, WorkspacePath: workspace, Permissions: ports.PermissionModeBypassPermissions}); err != nil {
		t.Fatal(err)
	}
	_, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{Env: env, Session: ports.SessionRef{WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: id}}, Permissions: ports.PermissionModeBypassPermissions})
	if err != nil || !ok {
		t.Fatalf("restore = %v, %v", ok, err)
	}
}

func TestErrorOriginStack(t *testing.T) {
	err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{})
	errorstest.RequireOriginStack(t, err, "adapters/agent/tau")
}
