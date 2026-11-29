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
	return kiroEngineInfo{Engine: kiroEngineV3, TrustWorkspace: true}
}

func TestDetectKiroEngineFollowsSavedSettingThenVersion(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a POSIX shell script as the fake Kiro CLI")
	}
	fake := func(t *testing.T, version, setting string) string {
		t.Helper()
		settings := `echo "error: No value associated with chat.agentEngine" >&2; exit 1`
		if setting != "" {
			settings = `echo "` + setting + ` (global)"`
		}
		script := "#!/bin/sh\n" +
			`if [ "$1" = "--version" ]; then echo "kiro-cli ` + version + `"; exit 0; fi` + "\n" +
			`if [ "$1" = "settings" ] && [ "$2" = "chat.agentEngine" ]; then ` + settings + `; exit 0; fi` + "\n" +
			"exit 2\n"
		path := filepath.Join(t.TempDir(), "kiro-cli")
		if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		return path
	}
	for _, tc := range []struct {
		version, setting string
		want             kiroEngineInfo
	}{
		{"2.37.1", "v3", kiroEngineInfo{Engine: kiroEngineV3, TrustWorkspace: true}},
		{"3.1.0", "v2", kiroEngineInfo{Engine: kiroEngineV2, TrustWorkspace: true}},
		{"3.1.0", "v1", kiroEngineInfo{Engine: kiroEngineV2, TrustWorkspace: true}},
		{"3.0.0", "", kiroEngineInfo{Engine: kiroEngineV3, TrustWorkspace: true}},
		{"2.37.1", "", kiroEngineInfo{Engine: kiroEngineV2, TrustWorkspace: true}},
		{"2.33.0", "v3", kiroEngineInfo{Engine: kiroEngineV3}},
		{"2.5.0", "", kiroEngineInfo{}},
	} {
		if got := detectKiroEngine(context.Background(), fake(t, tc.version, tc.setting)); got != tc.want {
			t.Fatalf("version %s setting %q = %+v, want %+v", tc.version, tc.setting, got, tc.want)
		}
	}
	if got := detectKiroEngine(context.Background(), filepath.Join(t.TempDir(), "missing")); got != (kiroEngineInfo{}) {
		t.Fatalf("missing binary = %+v, want V2", got)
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
		return kiroEngineInfo{Engine: kiroEngineV3}
	}}
	cmd, ok, err := plugin.GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Permissions: ports.PermissionModeAuto,
		Session:     ports.SessionRef{Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "uuid-123"}},
	})
	if err != nil || !ok {
		t.Fatalf("restore ok=%v err=%v", ok, err)
	}
	// 2.33 has V3 but not --trust-workspace.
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
		if !strings.HasPrefix(strings.TrimSpace(string(top["hooks"])), "{") {
			t.Fatalf("hooks = %s, want the object form both engines run", top["hooks"])
		}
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
			var hooks map[string][]kiroHookEntry
			if err := json.Unmarshal(top["hooks"], &hooks); err != nil {
				t.Fatalf("hooks = %s, want the object form: %v", top["hooks"], err)
			}
			if !slices.Contains(hooks["preToolUse"], kiroHookEntry{Matcher: "shell", Command: "./audit.sh"}) {
				t.Fatalf("user hook lost: %#v", hooks["preToolUse"])
			}
			for event, want := range map[string]string{"agentSpawn": "session-start", "stop": "stop", "userPromptSubmit": "user-prompt-submit", "preToolUse": "pre-tool-use"} {
				entries := hooks[event]
				count := 0
				for _, entry := range entries {
					if entry.Command == kiroHookCommandPrefix+want {
						count++
					}
				}
				if count != 1 {
					t.Fatalf("%s has %d AO %s hooks, want 1: %#v", event, count, want, entries)
				}
			}
		})
	}
}
