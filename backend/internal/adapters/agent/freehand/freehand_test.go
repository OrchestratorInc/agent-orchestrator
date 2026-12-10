package freehand

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func pluginWithBinary() *Plugin {
	return &Plugin{resolvedBinary: "/bin/freehand"}
}

func TestLaunchAndRestoreCommands(t *testing.T) {
	p := pluginWithBinary()
	ctx := context.Background()
	launch, err := p.GetLaunchCommand(ctx, ports.LaunchConfig{Config: ports.AgentConfig{Model: "claude-opus-5-5"}, Prompt: "do it"})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"/bin/freehand", "--model", "claude-opus-5-5"}; !reflect.DeepEqual(launch, want) {
		t.Fatalf("launch = %q, want %q", launch, want)
	}
	restore, ok, err := p.GetRestoreCommand(ctx, ports.RestoreConfig{Session: ports.SessionRef{Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "20261210-150113-87224c"}}})
	if err != nil || !ok {
		t.Fatalf("restore ok=%v err=%v", ok, err)
	}
	if want := []string{"/bin/freehand", "--resume", "20261210-150113-87224c"}; !reflect.DeepEqual(restore, want) {
		t.Fatalf("restore = %q, want %q", restore, want)
	}
	if _, ok, err := p.GetRestoreCommand(ctx, ports.RestoreConfig{}); ok || err != nil {
		t.Fatalf("restore without native ID: ok=%v err=%v", ok, err)
	}
	for _, id := range []string{"2026", "../sessions", "20261210-150113-87224C", "--fork"} {
		_, _, err := p.GetRestoreCommand(ctx, ports.RestoreConfig{Session: ports.SessionRef{Metadata: map[string]string{ports.MetadataKeyAgentSessionID: id}}})
		if err == nil {
			t.Fatalf("restore accepted native ID %q", id)
		}
	}
	if _, err := p.GetLaunchCommand(ctx, ports.LaunchConfig{AllowedTools: []string{"Bash"}}); err == nil {
		t.Fatal("launch accepted tool restrictions Freehand cannot enforce")
	}
}

func TestBuildAfterStartPromptCarriesStandingInstructions(t *testing.T) {
	p := pluginWithBinary()
	got, err := p.BuildAfterStartPrompt(context.Background(), ports.LaunchConfig{SystemPrompt: " Follow AO. ", Prompt: " Fix the test. "})
	if err != nil {
		t.Fatal(err)
	}
	if want := "## Orchestrator Standing Instructions\n\nFollow AO.\n\n## Orchestrator Task\n\nFix the test."; got != want {
		t.Fatalf("prompt = %q, want %q", got, want)
	}
	file := filepath.Join(t.TempDir(), "instructions.md")
	if err := os.WriteFile(file, []byte("From file\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err = p.BuildAfterStartPrompt(context.Background(), ports.LaunchConfig{SystemPromptFile: file, Prompt: "Task"})
	if err != nil || !strings.Contains(got, "From file") {
		t.Fatalf("prompt from file = %q, %v", got, err)
	}
	got, err = p.BuildAfterStartPrompt(context.Background(), ports.LaunchConfig{Prompt: "Only the task"})
	if err != nil || got != "Only the task" {
		t.Fatalf("prompt without instructions = %q, %v", got, err)
	}
}

func TestDetectTerminalActivity(t *testing.T) {
	p := pluginWithBinary()
	working := strings.Join([]string{
		" ● Running…  3s · esc to interrupt",
		" │  $ sleep 6; echo mock-done · 2s",
		strings.Repeat("─", 40),
		"› Write to the model; it reads this before its next step",
		strings.Repeat("─", 40),
		"  mock-model · high   enter queues a message",
	}, "\n")
	if state, ok := p.DetectTerminalActivity(working); !ok || state != domain.ActivityActive {
		t.Fatalf("working screen = %q, %v", state, ok)
	}
	idle := strings.Join([]string{
		" ╰─ ✓ Worked for 8s",
		strings.Repeat("─", 40),
		"› Ask anything · / commands · @ files",
		strings.Repeat("─", 40),
		"  mock-model · high   ? for shortcuts",
		"",
	}, "\n")
	if state, ok := p.DetectTerminalActivity(idle); !ok || state != domain.ActivityIdle {
		t.Fatalf("idle screen = %q, %v", state, ok)
	}
	quoted := strings.Join([]string{
		" ├─ The status row says esc to interrupt while it works.",
		" ╰─ ✓ Worked for 2s",
		strings.Repeat("─", 40),
		"› Ask anything · / commands · @ files",
		strings.Repeat("─", 40),
		"  mock-model · high   ? for shortcuts",
	}, "\n")
	if state, ok := p.DetectTerminalActivity(quoted); !ok || state != domain.ActivityIdle {
		t.Fatalf("reply quoting the status row = %q, %v", state, ok)
	}
	styled := "\x1b[38;5;141;1m› \x1b[38;5;247;22mWrite to the model; it reads this before its next step\x1b[m\n" +
		"\x1b[38;5;247m  mock-model · high\x1b[m   \x1b[38;5;247menter queues a message\x1b[m\n\n"
	if state, ok := p.DetectTerminalActivity(styled); !ok || state != domain.ActivityActive {
		t.Fatalf("styled working footer = %q, %v", state, ok)
	}
	if opts := p.TerminalActivityOptions(); !opts.PreferStyledOutput {
		t.Fatal("raw output does not end at the redrawn footer")
	}
	if _, ok := p.DetectTerminalActivity("$ freehand\nLoading…"); ok {
		t.Fatal("startup output reported an activity state")
	}
	if !p.ContinuouslyDetectTerminalActivity() {
		t.Fatal("turn starts are only visible on screen")
	}
}

func TestHookActivityAndSessionID(t *testing.T) {
	cases := map[string]domain.ActivityState{"session-start": domain.ActivityIdle, "post-tool-use": domain.ActivityActive, "stop": domain.ActivityIdle}
	for event, want := range cases {
		if got, ok := DeriveActivityState(event, nil); !ok || got != want {
			t.Fatalf("%s = %q, %v", event, got, ok)
		}
	}
	if _, ok := DeriveActivityState("pre-bash", nil); ok {
		t.Fatal("unmanaged event reported a state")
	}
	id, ok := SessionIDFromHook([]byte(`{"event": "post_turn", "session": "20261210-150113-87224c", "status": "replied"}`))
	if !ok || id != "20261210-150113-87224c" {
		t.Fatalf("session id = %q, %v", id, ok)
	}
	if _, ok := SessionIDFromHook([]byte(`{"session": "../../etc"}`)); ok {
		t.Fatal("accepted a malformed session id")
	}
}

func TestHooksPreserveUserConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("FREEHAND_HOME", home)
	workspace := t.TempDir()
	resolved, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		t.Fatal(err)
	}
	untrusted := t.TempDir()
	untrustedKey, err := filepath.EvalSymlinks(untrusted)
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(home, "config.json")
	original := `{"theme": "dark", "mcp_servers": {"x": {"command": "x"}}, "projects": {"` + untrustedKey + `": "untrusted"},
		"hooks": {"post_turn": "~/.freehand/hooks/notify.sh", "pre_bash": [{"command": "check.sh", "timeout_s": 5}]}}`
	if err := os.WriteFile(config, []byte(original), 0o600); err != nil {
		t.Fatal(err)
	}
	p := pluginWithBinary()
	ctx := context.Background()
	for range 2 {
		if err := p.GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.GetAgentHooks(ctx, ports.WorkspaceHookConfig{WorkspacePath: untrusted}); err != nil {
		t.Fatal(err)
	}
	settings := readConfig(t, config)
	if string(settings["theme"]) != `"dark"` || !strings.Contains(string(settings["mcp_servers"]), `"x"`) {
		t.Fatalf("unrelated settings changed: %s", settings)
	}
	var projects map[string]string
	mustUnmarshal(t, settings["projects"], &projects)
	if projects[resolved] != "trusted" || projects[untrustedKey] != "untrusted" {
		t.Fatalf("projects = %v", projects)
	}
	var hooks map[string][]json.RawMessage
	mustUnmarshal(t, settings["hooks"], &hooks)
	if got := commands(hooks["post_turn"]); !reflect.DeepEqual(got, []string{"~/.freehand/hooks/notify.sh", "ao hooks freehand stop"}) {
		t.Fatalf("post_turn = %q", got)
	}
	if got := commands(hooks["on_session_start"]); !reflect.DeepEqual(got, []string{"ao hooks freehand session-start"}) {
		t.Fatalf("on_session_start = %q", got)
	}
	if got := commands(hooks["pre_bash"]); !reflect.DeepEqual(got, []string{"check.sh"}) {
		t.Fatalf("pre_bash = %q", got)
	}
	if installed, err := p.AreHooksInstalled(ctx, workspace); err != nil || !installed {
		t.Fatalf("installed = %v, %v", installed, err)
	}
	if err := p.UninstallHooks(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	settings = readConfig(t, config)
	hooks = nil
	mustUnmarshal(t, settings["hooks"], &hooks)
	if _, ok := hooks["on_session_start"]; ok {
		t.Fatal("uninstall left an AO-only event")
	}
	if got := commands(hooks["post_turn"]); !reflect.DeepEqual(got, []string{"~/.freehand/hooks/notify.sh"}) {
		t.Fatalf("post_turn after uninstall = %q", got)
	}
	if installed, err := p.AreHooksInstalled(ctx, workspace); err != nil || installed {
		t.Fatalf("installed after uninstall = %v, %v", installed, err)
	}
}

func TestHooksRefuseMalformedConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("FREEHAND_HOME", home)
	config := filepath.Join(home, "config.json")
	if err := os.WriteFile(config, []byte(`{"hooks": [1, 2]`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := pluginWithBinary().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: t.TempDir()}); err == nil {
		t.Fatal("rewrote a config that is not valid JSON")
	}
	data, err := os.ReadFile(config)
	if err != nil || string(data) != `{"hooks": [1, 2]` {
		t.Fatalf("malformed config changed: %q, %v", data, err)
	}
}

func readConfig(t *testing.T, path string) map[string]json.RawMessage {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var settings map[string]json.RawMessage
	mustUnmarshal(t, data, &settings)
	return settings
}

func mustUnmarshal(t *testing.T, data []byte, out any) {
	t.Helper()
	if err := json.Unmarshal(data, out); err != nil {
		t.Fatalf("unmarshal %s: %v", data, err)
	}
}

func commands(entries []json.RawMessage) []string {
	var out []string
	for _, entry := range entries {
		out = append(out, entryCommand(entry))
	}
	return out
}
