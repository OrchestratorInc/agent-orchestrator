package kiro

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func v3Engine(context.Context, string) kiroEngineInfo {
	return kiroEngineInfo{Engine: kiroEngineV3, Pin: true, TrustWorkspace: true}
}

// fakeKiroCLI writes a Kiro CLI stand-in. help is the `chat --help` flag list
// ("" means the call fails) and setting the saved chat.agentEngine.
func fakeKiroCLI(t *testing.T, version, setting, help string) string {
	t.Helper()
	settings := `echo "error: No value associated with chat.agentEngine" >&2; exit 1`
	if setting != "" {
		settings = `echo "` + setting + ` (global)"`
	}
	helpCmd := `exit 3`
	if help != "" {
		helpCmd = `printf '%s\n' "Usage: kiro-cli chat [OPTIONS]" "      --trust-all-tools" ` + help
	}
	script := "#!/bin/sh\n" +
		`if [ "$1" = "--version" ]; then echo "kiro-cli ` + version + `"; exit 0; fi` + "\n" +
		`if [ "$1" = "settings" ] && [ "$2" = "chat.agentEngine" ]; then ` + settings + `; exit 0; fi` + "\n" +
		`if [ "$1" = "chat" ] && [ "$2" = "--help" ]; then ` + helpCmd + `; exit 0; fi` + "\n" +
		"exit 2\n"
	path := filepath.Join(t.TempDir(), "kiro-cli")
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

const kiroV3HelpFlags = `"      --trust-workspace" "      --agent-engine <ENGINE>" "      --v3" "      --v2"`

func TestDetectKiroEngineFollowsSavedSettingThenPlatform(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX shell script as the fake Kiro CLI")
	}
	defer func(goos string) { kiroGOOS = goos }(kiroGOOS)
	v3 := kiroEngineInfo{Engine: kiroEngineV3, Pin: true, TrustWorkspace: true}
	v2Pinned := kiroEngineInfo{Engine: kiroEngineV2, Pin: true, TrustWorkspace: true}
	for _, tc := range []struct {
		goos, version, setting, help string
		want                         kiroEngineInfo
	}{
		{"darwin", "2.37.1", "v3", kiroV3HelpFlags, v3},
		{"darwin", "3.1.0", "v2", kiroV3HelpFlags, v2Pinned},
		{"darwin", "3.1.0", "v1", kiroV3HelpFlags, v2Pinned},
		{"darwin", "3.0.0", "", kiroV3HelpFlags, v3},
		{"windows", "3.0.0", "", kiroV3HelpFlags, v3},
		// Kiro starts V2 on Linux with an older glibc and exits on --v3, and
		// nothing reports which applies, so an unsaved engine stays on V2.
		{"linux", "3.0.0", "", kiroV3HelpFlags, v2Pinned},
		{"linux", "3.0.0", "v3", kiroV3HelpFlags, v3},
		{"darwin", "2.37.1", "", kiroV3HelpFlags, v2Pinned},
		// Without engine flags in the help, AO cannot pin and adds nothing.
		{"darwin", "2.5.0", "", `"      --trust-tools <TOOL_NAMES>"`, kiroEngineInfo{}},
		{"darwin", "3.0.0", "", "", kiroEngineInfo{Engine: kiroEngineV3}},
	} {
		kiroGOOS = tc.goos
		if got := detectKiroEngine(context.Background(), fakeKiroCLI(t, tc.version, tc.setting, tc.help)); got != tc.want {
			t.Fatalf("%s %s setting %q = %+v, want %+v", tc.goos, tc.version, tc.setting, got, tc.want)
		}
	}
	if got := detectKiroEngine(context.Background(), filepath.Join(t.TempDir(), "missing")); got != (kiroEngineInfo{}) {
		t.Fatalf("missing binary = %+v, want V2", got)
	}
}

func TestReviewerEngineArgsRefusesAnUnreadableCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX shell script as the fake Kiro CLI")
	}
	ctx := context.Background()
	if args, err := ReviewerEngineArgs(ctx, fakeKiroCLI(t, "3.0.0", "", kiroV3HelpFlags)); err != nil || !slices.Equal(args, []string{"--v2"}) {
		t.Fatalf("CLI with V3 = %#v, %v; want --v2", args, err)
	}
	if args, err := ReviewerEngineArgs(ctx, fakeKiroCLI(t, "2.5.0", "", `"      --trust-tools <TOOL_NAMES>"`)); err != nil || len(args) != 0 {
		t.Fatalf("CLI before V3 = %#v, %v; want no flag", args, err)
	}
	if args, err := ReviewerEngineArgs(ctx, fakeKiroCLI(t, "3.0.0", "", "")); err == nil {
		t.Fatalf("unreadable help = %#v, want an error so the reviewer does not start unpinned", args)
	}
}

func TestV3LaunchUsesProfilePermissionsInsteadOfTrustFlags(t *testing.T) {
	// --trust-all-tools opens V3's "trust all tools mode" confirmation, whose
	// default answer exits, and interactive V3 ignores --trust-tools.
	for _, mode := range []ports.PermissionMode{
		ports.PermissionModeDefault, ports.PermissionModeAcceptEdits,
		ports.PermissionModeAuto, ports.PermissionModeBypassPermissions,
	} {
		plugin := &Plugin{resolvedBinary: "kiro-cli", detectEngine: v3Engine}
		cmd, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{Permissions: mode, Kind: domain.KindWorker, Prompt: "task"})
		if err != nil {
			t.Fatal(err)
		}
		if want := []string{"kiro-cli", "chat", "--v3", "--trust-workspace", "--agent", "ao"}; !reflect.DeepEqual(cmd, want) {
			t.Fatalf("%s launch = %#v, want %#v", mode, cmd, want)
		}
	}

	plugin := &Plugin{resolvedBinary: "kiro-cli", detectEngine: func(context.Context, string) kiroEngineInfo {
		return kiroEngineInfo{Engine: kiroEngineV3, Pin: true}
	}}
	cmd, ok, err := plugin.GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Permissions: ports.PermissionModeAuto,
		Session:     ports.SessionRef{Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "uuid-123"}},
	})
	if err != nil || !ok {
		t.Fatalf("restore ok=%v err=%v", ok, err)
	}
	// A CLI with V3 but without --trust-workspace (2.33).
	if want := []string{"kiro-cli", "chat", "--v3", "--agent", "ao", "--resume-id", "uuid-123"}; !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore = %#v, want %#v", cmd, want)
	}
}

func TestV2AgentFileApprovesAutoAndBypassThroughAllowedTools(t *testing.T) {
	promptFile := writeKiroPromptFile(t)
	for mode, want := range map[ports.PermissionMode]string{
		ports.PermissionModeDefault:           `[]`,
		ports.PermissionModeAcceptEdits:       `[]`,
		ports.PermissionModeAuto:              `["*"]`,
		ports.PermissionModeBypassPermissions: `["*"]`,
	} {
		workspace := t.TempDir()
		plugin := &Plugin{resolvedBinary: "kiro-cli"}
		if err := plugin.GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
			WorkspacePath: workspace, SystemPromptFile: promptFile,
			Config: ports.AgentConfig{Permissions: mode},
		}); err != nil {
			t.Fatal(err)
		}
		top := readKiroAgentFile(t, workspace)
		if got := strings.Join(strings.Fields(string(top["allowedTools"])), ""); got != want {
			t.Fatalf("%s allowedTools = %s, want %s", mode, top["allowedTools"], want)
		}
		if _, ok := top["permissions"]; ok {
			t.Fatalf("%s V2 agent file has permissions, which V2 refuses", mode)
		}
	}

	// A mode switch rewrites the managed list rather than keeping the old one.
	workspace := t.TempDir()
	plugin := &Plugin{resolvedBinary: "kiro-cli"}
	for _, mode := range []ports.PermissionMode{ports.PermissionModeBypassPermissions, ports.PermissionModeDefault} {
		if err := plugin.GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
			WorkspacePath: workspace, SystemPromptFile: promptFile, Config: ports.AgentConfig{Permissions: mode},
		}); err != nil {
			t.Fatal(err)
		}
	}
	if got := strings.Join(strings.Fields(string(readKiroAgentFile(t, workspace)["allowedTools"])), ""); got != `[]` {
		t.Fatalf("after switching to default, allowedTools = %s, want []", got)
	}

	// A V2 bypass launch's ["*"] must not survive a switch to V3, where the
	// permissions block is the only approval source.
	workspace = t.TempDir()
	if err := (&Plugin{resolvedBinary: "kiro-cli"}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace, SystemPromptFile: promptFile, Config: ports.AgentConfig{Permissions: ports.PermissionModeBypassPermissions},
	}); err != nil {
		t.Fatal(err)
	}
	if err := (&Plugin{resolvedBinary: "kiro-cli", detectEngine: v3Engine}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
		WorkspacePath: workspace, SystemPromptFile: promptFile, Config: ports.AgentConfig{Permissions: ports.PermissionModeDefault},
	}); err != nil {
		t.Fatal(err)
	}
	if value, ok := readKiroAgentFile(t, workspace)["allowedTools"]; ok {
		t.Fatalf("after switching to V3 default, allowedTools = %s, want it removed", value)
	}
}

func TestPinnedV2LaunchNamesTheEngine(t *testing.T) {
	// On Linux with no saved engine Kiro 3.0 may start V3 or V2, so AO names
	// the engine it wrote the agent file for.
	plugin := &Plugin{resolvedBinary: "kiro-cli", detectEngine: func(context.Context, string) kiroEngineInfo {
		return kiroEngineInfo{Engine: kiroEngineV2, Pin: true, TrustWorkspace: true}
	}}
	cmd, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{Permissions: ports.PermissionModeAcceptEdits, Kind: domain.KindWorker, Prompt: "task"})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"kiro-cli", "chat", "--v2", "--agent", "ao", "--trust-tools=fs_read,fs_write"}; !reflect.DeepEqual(cmd, want) {
		t.Fatalf("launch = %#v, want %#v", cmd, want)
	}
}

func TestUninstallKeepsOtherV3Hooks(t *testing.T) {
	workspace := t.TempDir()
	path := kiroAgentPath(workspace)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(kiroV3UpgradedAgent), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := (&Plugin{}).UninstallHooks(context.Background(), workspace); err != nil {
		t.Fatal(err)
	}
	var entries []kiroV3Hook
	if err := json.Unmarshal(readKiroAgentFile(t, workspace)["hooks"], &entries); err != nil {
		t.Fatalf("hooks after uninstall: %v", err)
	}
	var names []string
	for _, entry := range entries {
		if isKiroManagedHook(entry.Action.Command) {
			t.Fatalf("AO hook left after uninstall: %+v", entry)
		}
		names = append(names, entry.Name)
	}
	if !slices.Equal(names, []string{"mine", "agent-hook"}) {
		t.Fatalf("hooks after uninstall = %v, want the user's two kept in array form", names)
	}
}

func TestPromptReadinessHoldsForV3StartupConfirmations(t *testing.T) {
	hints, err := (&Plugin{}).PromptReadinessHints(context.Background(), ports.LaunchConfig{})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Kiro is running in trust all tools mode", "Trust this workspace?"} {
		if !slices.Contains(hints.BlockingPatterns, want) {
			t.Fatalf("blocking patterns = %#v, want %q", hints.BlockingPatterns, want)
		}
	}
}

func writeKiroPromptFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "system.md")
	if err := os.WriteFile(path, []byte("standing AO instructions\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func readKiroAgentFile(t *testing.T, workspace string) map[string]json.RawMessage {
	t.Helper()
	data, err := os.ReadFile(kiroAgentPath(workspace))
	if err != nil {
		t.Fatal(err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(data, &top); err != nil {
		t.Fatalf("decode %s: %v", data, err)
	}
	return top
}

func TestV3AgentFileCarriesPermissionsForEachApprovalMode(t *testing.T) {
	promptFile := writeKiroPromptFile(t)
	for mode, want := range map[ports.PermissionMode]string{
		ports.PermissionModeDefault:           `{"rules":[]}`,
		ports.PermissionModeAcceptEdits:       `{"rules":[{"capability":"fs_read","effect":"allow"},{"capability":"fs_write","effect":"allow"}]}`,
		ports.PermissionModeAuto:              `{"rules":[{"capability":"all","effect":"allow"}]}`,
		ports.PermissionModeBypassPermissions: `{"rules":[{"capability":"all","effect":"allow"}]}`,
	} {
		workspace := t.TempDir()
		plugin := &Plugin{resolvedBinary: "kiro-cli", detectEngine: v3Engine}
		if err := plugin.GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
			WorkspacePath: workspace, SystemPromptFile: promptFile,
			Config: ports.AgentConfig{Permissions: mode},
		}); err != nil {
			t.Fatal(err)
		}
		top := readKiroAgentFile(t, workspace)
		var got any
		_ = json.Unmarshal(top["permissions"], &got)
		var wantValue any
		_ = json.Unmarshal([]byte(want), &wantValue)
		if !reflect.DeepEqual(got, wantValue) {
			t.Fatalf("%s permissions = %s, want %s", mode, top["permissions"], want)
		}
		// V3 skips a file with allowedTools and no permissions, and ignores
		// toolsSettings and toolAliases; AO's empty defaults are not written.
		for _, key := range []string{"allowedTools", "toolsSettings", "toolAliases"} {
			if _, ok := top[key]; ok {
				t.Fatalf("%s agent file has V2-only %q: %s", mode, key, top[key])
			}
		}
		assertKiroV3AOHooks(t, top["hooks"])
	}
}

// kiroV3UpgradedAgent is what Kiro V3 wrote over a V2-format ao.json in a live
// run on Kiro CLI 2.37.1: array-form hooks, a permissions block and a marker.
const kiroV3UpgradedAgent = `{
  "name": "ao",
  "prompt": "old",
  "tools": ["*"],
  "allowedTools": [],
  "toolsSettings": {},
  "toolAliases": {},
  "hooks": [
    {"name": "agentSpawn-0", "trigger": "agentSpawn", "action": {"type": "command", "command": "ao hooks kiro session-start"}, "timeout": 10},
    {"name": "stop-0", "trigger": "stop", "action": {"type": "command", "command": "ao hooks kiro stop"}, "timeout": 10},
    {"name": "mine", "trigger": "PreToolUse", "matcher": "shell", "action": {"type": "command", "command": "./audit.sh"}},
    {"name": "agent-hook", "trigger": "Stop", "action": {"type": "agent", "prompt": "summarize"}}
  ],
  "permissions": {"rules": [{"capability": "fs_read", "match": ["./**"], "effect": "allow"}]},
  "kiroUpgrade": {"revision": 2}
}
`

func TestAgentHooksReadBackAFileKiroV3Upgraded(t *testing.T) {
	promptFile := writeKiroPromptFile(t)
	for name, engine := range map[string]kiroEngineInfo{"v2": {}, "v3": {Engine: kiroEngineV3, TrustWorkspace: true}} {
		t.Run(name, func(t *testing.T) {
			workspace := t.TempDir()
			path := kiroAgentPath(workspace)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(kiroV3UpgradedAgent), 0o600); err != nil {
				t.Fatal(err)
			}
			plugin := &Plugin{resolvedBinary: "kiro-cli", detectEngine: func(context.Context, string) kiroEngineInfo { return engine }}
			// Before the fix this failed to parse the hooks array, so restoring
			// any Kiro session on V3 stopped at "agent hooks".
			if err := plugin.GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{
				WorkspacePath: workspace, SystemPromptFile: promptFile,
				Config: ports.AgentConfig{Permissions: ports.PermissionModeAuto},
			}); err != nil {
				t.Fatalf("GetAgentHooks over a V3-upgraded file: %v", err)
			}
			top := readKiroAgentFile(t, workspace)
			if _, ok := top["kiroUpgrade"]; ok {
				t.Fatal("kiroUpgrade marker kept")
			}
			_, hasPermissions := top["permissions"]
			if hasPermissions != (engine.Engine == kiroEngineV3) {
				t.Fatalf("permissions present = %v on %s; V2 refuses the key and V3 needs it", hasPermissions, name)
			}
			if engine.Engine == kiroEngineV3 {
				// V3 keeps the array form, with every hook AO does not own
				// written back unchanged, agent actions included.
				hooks := assertKiroV3AOHooks(t, top["hooks"])
				for _, want := range []string{
					`{"name": "mine", "trigger": "PreToolUse", "matcher": "shell", "action": {"type": "command", "command": "./audit.sh"}}`,
					`{"name": "agent-hook", "trigger": "Stop", "action": {"type": "agent", "prompt": "summarize"}}`,
				} {
					if !slices.ContainsFunc(hooks, func(raw json.RawMessage) bool { return jsonEqual(t, raw, want) }) {
						t.Fatalf("hooks lost %s:\n%s", want, top["hooks"])
					}
				}
				return
			}
			// V2 reads only the object form: the user's command hook joins its
			// event, and the agent action, which V2 cannot run, is left out.
			var hooks map[string][]kiroHookEntry
			if err := json.Unmarshal(top["hooks"], &hooks); err != nil {
				t.Fatalf("hooks = %s, want the object form: %v", top["hooks"], err)
			}
			if !slices.Contains(hooks["preToolUse"], kiroHookEntry{Matcher: "shell", Command: "./audit.sh"}) {
				t.Fatalf("user hook lost: %#v", hooks["preToolUse"])
			}
			for event, want := range map[string]string{"agentSpawn": "session-start", "stop": "stop", "userPromptSubmit": "user-prompt-submit", "preToolUse": "pre-tool-use"} {
				count := 0
				for _, entry := range hooks[event] {
					if entry.Command == kiroHookCommandPrefix+want {
						count++
					}
				}
				if count != 1 {
					t.Fatalf("%s has %d AO %s hooks, want 1: %#v", event, count, want, hooks[event])
				}
			}
		})
	}
}

// assertKiroV3AOHooks checks V3 array-form hooks hold each AO hook once, as a
// command action on its camelCase trigger, and returns the entries.
func assertKiroV3AOHooks(t *testing.T, raw json.RawMessage) []json.RawMessage {
	t.Helper()
	var entries []json.RawMessage
	if err := json.Unmarshal(raw, &entries); err != nil {
		t.Fatalf("hooks = %s, want V3's array form: %v", raw, err)
	}
	for _, spec := range kiroManagedHooks {
		count := 0
		for _, entry := range entries {
			var hook kiroV3Hook
			_ = json.Unmarshal(entry, &hook)
			if hook.Trigger == spec.Event && hook.Action.Type == "command" && hook.Action.Command == spec.Command {
				count++
			}
		}
		if count != 1 {
			t.Fatalf("%d entries for AO's %s hook %q, want 1:\n%s", count, spec.Event, spec.Command, raw)
		}
	}
	return entries
}

func jsonEqual(t *testing.T, raw json.RawMessage, want string) bool {
	t.Helper()
	var a, b any
	if json.Unmarshal(raw, &a) != nil || json.Unmarshal([]byte(want), &b) != nil {
		return false
	}
	return reflect.DeepEqual(a, b)
}
