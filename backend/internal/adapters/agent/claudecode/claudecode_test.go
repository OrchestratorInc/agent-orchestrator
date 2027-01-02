package claudecode

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hooksjson"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func init() { geteuid = func() int { return 1000 } }

func TestRootDowngradesFullAccessUnlessTheChildEnvIsASandbox(t *testing.T) {
	old := geteuid
	geteuid = func() int { return 0 }
	t.Cleanup(func() { geteuid = old })
	plugin := &Plugin{resolvedBinary: "claude"}
	for _, tt := range []struct {
		name, daemon string
		env          map[string]string
		settings     string
		want         string
	}{
		{"no sandbox", "", nil, "", "acceptEdits"},
		{"project sandbox", "", map[string]string{"IS_SANDBOX": "1"}, "", "bypassPermissions"},
		{"daemon sandbox", "1", nil, "", "bypassPermissions"},
		{"project overrides daemon", "1", map[string]string{"IS_SANDBOX": "0"}, "", "acceptEdits"},
		{"bubblewrap", "", map[string]string{"CLAUDE_CODE_BUBBLEWRAP": "true"}, "", "bypassPermissions"},
		{"bubblewrap off", "", map[string]string{"CLAUDE_CODE_BUBBLEWRAP": "0"}, "", "acceptEdits"},
		{"user settings sandbox", "", nil, `{"env":{"IS_SANDBOX":"1"}}`, "bypassPermissions"},
		{"user settings number", "", nil, `{"env":{"IS_SANDBOX":1}}`, "bypassPermissions"},
		{"user settings override the env", "1", nil, `{"env":{"IS_SANDBOX":"0"}}`, "acceptEdits"},
		{"unreadable user settings", "", nil, `{`, "acceptEdits"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("IS_SANDBOX", tt.daemon)
			t.Setenv("CLAUDE_CODE_BUBBLEWRAP", "")
			configDir := t.TempDir()
			t.Setenv("CLAUDE_CONFIG_DIR", configDir)
			if tt.settings != "" {
				if err := os.WriteFile(filepath.Join(configDir, "settings.json"), []byte(tt.settings), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			launch, err := plugin.GetLaunchCommand(context.Background(), ports.LaunchConfig{SessionID: "s-1", Permissions: ports.PermissionModeBypassPermissions, Env: tt.env})
			if err != nil {
				t.Fatal(err)
			}
			restore, ok, err := plugin.GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: ports.SessionRef{ID: "s-1"}, Permissions: ports.PermissionModeBypassPermissions, Env: tt.env})
			if err != nil || !ok {
				t.Fatalf("restore ok = %v, err = %v", ok, err)
			}
			for _, cmd := range [][]string{launch, restore} {
				if i := slices.Index(cmd, "--permission-mode") + 1; i == 0 || cmd[i] != tt.want {
					t.Errorf("command = %v, want --permission-mode %s", cmd, tt.want)
				}
				if got := strings.Contains(strings.Join(cmd, " "), rootPermissionNotice); got != (tt.want == "acceptEdits") {
					t.Errorf("command = %v, shows the root notice = %v", cmd, got)
				}
			}
		})
	}
}

func TestResolveClaudeBinaryFindsLocalAppDataNPMShimOnWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows install location")
	}
	localAppData := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("APPDATA", "")
	t.Setenv("LOCALAPPDATA", localAppData)
	t.Setenv("USERPROFILE", t.TempDir())
	want := filepath.Join(localAppData, "npm", "claude.cmd")
	if err := os.MkdirAll(filepath.Dir(want), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(want, []byte("@echo off\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := ResolveClaudeBinary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("ResolveClaudeBinary() = %q, want %q", got, want)
	}
}

func TestNativeConversationIDUsesTheSameClaudeUUIDAcrossInterfaces(t *testing.T) {
	p := &Plugin{}
	tuiID, ok, err := p.NativeConversationID(context.Background(), ports.SessionRef{
		ID: "ao-session-1", Metadata: map[string]string{},
	}, domain.SessionModeTUI, "")
	if err != nil || !ok || tuiID != claudeSessionUUID("ao-session-1") {
		t.Fatalf("TUI native id = %q ok=%v err=%v", tuiID, ok, err)
	}
	chatID, ok, err := p.NativeConversationID(context.Background(), ports.SessionRef{
		ID: "ao-session-1", Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "stale"},
	}, domain.SessionModeChat, tuiID)
	if err != nil || !ok || chatID != tuiID {
		t.Fatalf("Chat native id = %q ok=%v err=%v", chatID, ok, err)
	}
}

func TestWindowsNativeClaudeCandidatesForNPMShim(t *testing.T) {
	shim := filepath.Join("prefix", "claude.cmd")
	want := []string{
		filepath.Join("prefix", "claude.exe"),
		filepath.Join("prefix", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
	}
	if got := windowsNativeClaudeCandidatesForShim(shim); !reflect.DeepEqual(got, want) {
		t.Fatalf("candidates = %#v, want %#v", got, want)
	}
}

func TestResolveNativeWindowsClaudeFindsNPMExecutable(t *testing.T) {
	prefix := t.TempDir()
	shim := filepath.Join(prefix, "claude.cmd")
	if err := os.WriteFile(shim, []byte("@echo off\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(prefix, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
	if err := os.MkdirAll(filepath.Dir(want), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(want, []byte("native claude"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := resolveNativeWindowsClaude(shim, "windows"); got != want {
		t.Fatalf("resolved binary = %q, want %q", got, want)
	}
	if got := resolveNativeWindowsClaude(shim, "linux"); got != shim {
		t.Fatalf("non-Windows resolution = %q, want unchanged shim %q", got, shim)
	}
}

func TestNativeConversationExistsRequiresPersistedClaudeTranscript(t *testing.T) {
	configDir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", configDir)
	p := &Plugin{}
	id := claudeSessionUUID("ao-session-1")

	exists, err := p.NativeConversationExists(context.Background(), ports.SessionRef{}, id, nil)
	if err != nil {
		t.Fatal(err)
	}
	if exists {
		t.Fatal("reserved id without a transcript reported as persisted")
	}

	projectDir := filepath.Join(configDir, "projects", "-tmp-worktree")
	if err := os.MkdirAll(projectDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projectDir, id+".jsonl"), []byte("{\"type\":\"user\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	exists, err = p.NativeConversationExists(context.Background(), ports.SessionRef{}, id, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !exists {
		t.Fatal("persisted transcript was not found")
	}

	// Project/session env is the environment Claude itself receives and must win
	// over the daemon's ambient configuration directory.
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	exists, err = p.NativeConversationExists(context.Background(), ports.SessionRef{}, id,
		map[string]string{"CLAUDE_CONFIG_DIR": configDir})
	if err != nil || !exists {
		t.Fatalf("session env transcript lookup: exists=%v err=%v", exists, err)
	}
}

func TestGetLaunchCommandBypassWithPrompt(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}

	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Permissions: ports.PermissionModeBypassPermissions,
		Prompt:      "-add a health check",
	})
	if err != nil {
		t.Fatal(err)
	}

	want := []string{
		"claude",
		"--permission-mode", "bypassPermissions", "--settings", bypassNudgeGuard,
		"--", "-add a health check",
	}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("unexpected command\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetLaunchCommandAvoidsTranscriptOfReusedAOSessionID(t *testing.T) {
	configDir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", configDir)
	p := &Plugin{resolvedBinary: "claude"}
	derived := claudeSessionUUID("flash-1")

	sessionIDFlag := func(t *testing.T) string {
		t.Helper()
		cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{SessionID: "flash-1"})
		if err != nil {
			t.Fatal(err)
		}
		for i, arg := range cmd {
			if arg == "--session-id" && i+1 < len(cmd) {
				return cmd[i+1]
			}
		}
		t.Fatalf("no --session-id in %#v", cmd)
		return ""
	}

	if got := sessionIDFlag(t); got != derived {
		t.Fatalf("fresh launch session id = %q, want derived %q", got, derived)
	}

	project := filepath.Join(configDir, "projects", "-old-data-dir-flash-1")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, derived+".jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	got := sessionIDFlag(t)
	if got == derived {
		t.Fatalf("launch reused the derived id %q that already has a transcript", derived)
	}
	if _, err := uuid.Parse(got); err != nil {
		t.Fatalf("fallback session id %q is not a UUID: %v", got, err)
	}
}

func TestGetLaunchCommandMapsPermissionModes(t *testing.T) {
	tests := []struct {
		name        string
		permission  ports.PermissionMode
		want        []string
		notExpected string
	}{
		{"default omits flag (defers to settings.json)", ports.PermissionModeDefault, nil, "--permission-mode"},
		{"accept-edits", ports.PermissionModeAcceptEdits, []string{"--permission-mode", "acceptEdits"}, ""},
		{"auto", ports.PermissionModeAuto, []string{"--permission-mode", "auto"}, ""},
		{"bypass-permissions", ports.PermissionModeBypassPermissions, []string{"--permission-mode", "bypassPermissions"}, ""},
		{"empty omits permission flags", "", nil, "--permission-mode"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := &Plugin{resolvedBinary: "claude"}
			cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
				Permissions: tt.permission,
			})
			if err != nil {
				t.Fatal(err)
			}
			if len(tt.want) > 0 && !containsSubsequence(cmd, tt.want) {
				t.Fatalf("command %#v does not contain %#v", cmd, tt.want)
			}
			if tt.notExpected != "" && contains(cmd, tt.notExpected) {
				t.Fatalf("command %#v unexpectedly contains %q", cmd, tt.notExpected)
			}
		})
	}
}

func TestGetLaunchCommandAppendsSystemPromptFromFile(t *testing.T) {
	dir := t.TempDir()
	promptFile := filepath.Join(dir, "system.md")
	if err := os.WriteFile(promptFile, []byte("You are an orchestrator.\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	p := &Plugin{resolvedBinary: "claude"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		SystemPromptFile: promptFile,
		Prompt:           "do the thing",
	})
	if err != nil {
		t.Fatal(err)
	}

	want := []string{
		"claude",
		"--append-system-prompt-file", promptFile,
		"--", "do the thing",
	}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("unexpected command\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetLaunchCommandSystemPromptFileTakesPrecedenceOverInline(t *testing.T) {
	promptFile := filepath.Join(t.TempDir(), "system.md")
	if err := os.WriteFile(promptFile, []byte("file instructions\n"), 0600); err != nil {
		t.Fatal(err)
	}

	p := &Plugin{resolvedBinary: "claude"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		SystemPrompt:     "inline instructions",
		SystemPromptFile: promptFile,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !containsSubsequence(cmd, []string{"--append-system-prompt-file", promptFile}) {
		t.Fatalf("command %#v does not use the system prompt file", cmd)
	}
	if contains(cmd, "inline instructions") {
		t.Fatalf("command %#v unexpectedly embeds the inline system prompt", cmd)
	}
}

func TestGetLaunchCommandInlineSystemPromptFallback(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		SystemPrompt: "inline instructions",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !containsSubsequence(cmd, []string{"--append-system-prompt", "inline instructions"}) {
		t.Fatalf("command %#v does not append the inline system prompt fallback", cmd)
	}
}

func TestGetLaunchCommandRejectsMissingSystemPromptFile(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	_, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		SystemPromptFile: filepath.Join(t.TempDir(), "does-not-exist.md"),
	})
	if err == nil {
		t.Fatal("expected error for missing system prompt file")
	}
}

func TestGetLaunchCommandInjectsSessionID(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		SessionID: "e0tt49",
		Prompt:    "do the thing",
	})
	if err != nil {
		t.Fatal(err)
	}
	wantUUID := claudeSessionUUID("e0tt49")
	if !containsSubsequence(cmd, []string{"--session-id", wantUUID}) {
		t.Fatalf("command %#v missing --session-id %q", cmd, wantUUID)
	}

	// No SessionID → no --session-id flag.
	cmd, err = p.GetLaunchCommand(context.Background(), ports.LaunchConfig{Prompt: "x"})
	if err != nil {
		t.Fatal(err)
	}
	if contains(cmd, "--session-id") {
		t.Fatalf("command %#v unexpectedly contains --session-id", cmd)
	}
}

func TestGetLaunchCommandUsesRequestedNativeSessionID(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	requested := "019f9f7c-53c0-7f10-8d56-a8a979dd7001"
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		SessionID:       "stable-ao-session",
		NativeSessionID: requested,
		Prompt:          "continue",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !containsSubsequence(cmd, []string{"--session-id", requested}) {
		t.Fatalf("command %#v missing requested native session id", cmd)
	}
	if contains(cmd, claudeSessionUUID("stable-ao-session")) {
		t.Fatalf("command %#v used AO-derived id despite explicit native id", cmd)
	}
}

func TestGetLaunchCommandRejectsInvalidRequestedNativeSessionID(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	if _, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		NativeSessionID: "not-a-uuid",
	}); err == nil {
		t.Fatal("expected invalid native session id error")
	}
}

func TestNewNativeSessionIDReturnsDistinctClaudeUUIDs(t *testing.T) {
	p := &Plugin{}
	first := p.NewNativeSessionID()
	second := p.NewNativeSessionID()
	if first == second {
		t.Fatalf("fresh native ids collided: %q", first)
	}
	if _, err := uuid.Parse(first); err != nil {
		t.Fatalf("first native id %q is not a UUID: %v", first, err)
	}
	if _, err := uuid.Parse(second); err != nil {
		t.Fatalf("second native id %q is not a UUID: %v", second, err)
	}
}

func TestNativeSessionConfigDirUsesRuntimeOverride(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "claude-profile")
	got, err := (&Plugin{}).NativeSessionConfigDir(context.Background(), map[string]string{
		claudeConfigDirEnv: dir,
	})
	if err != nil {
		t.Fatal(err)
	}
	if got != dir {
		t.Fatalf("config dir = %q, want %q", got, dir)
	}
}

func TestNativeSessionConfigDirExplicitEmptyIgnoresDaemonOverride(t *testing.T) {
	home := t.TempDir()
	t.Setenv(claudeConfigDirEnv, filepath.Join(t.TempDir(), "daemon-claude-profile"))

	got, err := (&Plugin{}).NativeSessionConfigDir(context.Background(), map[string]string{
		claudeConfigDirEnv: "",
		"HOME":             home,
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(home, ".claude"); got != want {
		t.Fatalf("config dir = %q, want provider default %q", got, want)
	}
}

func TestLocateAndProbeNativeSessionTranscript(t *testing.T) {
	configDir := t.TempDir()
	sessionID := "019f9f7c-53c0-7f10-8d56-a8a979dd7001"
	transcript := filepath.Join(configDir, "projects", "encoded-workspace", sessionID+".jsonl")
	if err := os.MkdirAll(filepath.Dir(transcript), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(transcript, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	ref := ports.NativeSessionRef{NativeSessionID: sessionID, ConfigDir: configDir}
	p := &Plugin{}
	path, ok, err := p.LocateTranscript(context.Background(), ref)
	if err != nil || !ok {
		t.Fatalf("LocateTranscript = (%q, %v, %v), want transcript", path, ok, err)
	}
	if path != transcript {
		t.Fatalf("path = %q, want %q", path, transcript)
	}
	availability, err := p.ProbeNativeSession(context.Background(), ref)
	if err != nil {
		t.Fatal(err)
	}
	if availability != ports.NativeSessionAvailabilityAvailable {
		t.Fatalf("availability = %q, want available", availability)
	}

	ref.NativeSessionID = "019f9f7c-53c0-7f10-8d56-a8a979dd7002"
	availability, err = p.ProbeNativeSession(context.Background(), ref)
	if err != nil {
		t.Fatal(err)
	}
	if availability != ports.NativeSessionAvailabilityUnavailable {
		t.Fatalf("missing availability = %q, want unavailable", availability)
	}
}

func TestProbeNativeSessionUnknownWithoutConfigDir(t *testing.T) {
	availability, err := (&Plugin{}).ProbeNativeSession(context.Background(), ports.NativeSessionRef{
		NativeSessionID: "019f9f7c-53c0-7f10-8d56-a8a979dd7001",
	})
	if err != nil {
		t.Fatal(err)
	}
	if availability != ports.NativeSessionAvailabilityUnknown {
		t.Fatalf("availability = %q, want unknown", availability)
	}
}

func TestClaudeSessionUUIDDeterministicAndUnique(t *testing.T) {
	a1 := claudeSessionUUID("alpha")
	a2 := claudeSessionUUID("alpha")
	b := claudeSessionUUID("beta")
	if a1 != a2 {
		t.Fatalf("derivation not deterministic: %q != %q", a1, a2)
	}
	if a1 == b {
		t.Fatalf("distinct ids collided: both %q", a1)
	}
	if _, err := uuid.Parse(a1); err != nil {
		t.Fatalf("derived value is not a valid UUID: %q (%v)", a1, err)
	}
}

func TestGetAgentHooksInstallsClaudeHooks(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	workspace := t.TempDir()
	settingsDir := filepath.Join(workspace, ".claude")
	if err := os.MkdirAll(settingsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(settingsDir, "settings.local.json")
	// Pre-seed a user's own Stop hook + an unrelated setting; both must survive.
	existing := `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"my own stop hook","timeout":5}]}]},"permissions":{"defaultMode":"plan"}}`
	if err := os.WriteFile(settingsPath, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg := ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "sess-1", WorkspacePath: workspace}
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	// A second install must not duplicate AO hook commands.
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Hooks       map[string][]hooksjson.MatcherGroup `json:"hooks"`
		Permissions json.RawMessage                     `json:"permissions"`
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	if config.Hooks == nil {
		t.Fatalf("hooks object missing: %s", data)
	}

	// Every managed command is installed exactly once under its event.
	for _, spec := range claudeManagedHooks {
		if got := countClaudeHookCommand(config.Hooks[spec.Event], spec.Command); got != 1 {
			t.Fatalf("%s command %q count = %d, want 1", spec.Event, spec.Command, got)
		}
	}
	// Existing user hook preserved.
	if countClaudeHookCommand(config.Hooks["Stop"], "my own stop hook") != 1 {
		t.Fatalf("existing Stop hook not preserved: %#v", config.Hooks["Stop"])
	}
	// Unrelated settings preserved.
	if len(config.Permissions) == 0 {
		t.Fatalf("unrelated settings clobbered: %s", data)
	}
	// SessionStart must fire on resume (and clear/compact/fork) as well as a
	// fresh startup: a --resume relaunch otherwise never confirms the native
	// session id under the new RuntimeLaunchID until the user types again (#4122).
	if m := matcherForCommand(config.Hooks["SessionStart"], "ao hooks claude-code session-start"); m == nil || *m != "startup|resume|clear|compact|fork" {
		t.Fatalf("SessionStart matcher = %v, want startup|resume|clear|compact|fork", m)
	}
	if m := matcherForCommand(config.Hooks["UserPromptSubmit"], "ao hooks claude-code user-prompt-submit"); m != nil {
		t.Fatalf("UserPromptSubmit matcher = %v, want none", m)
	}
	// Notification and SessionEnd install with no matcher (they fire for all
	// sub-types; the handler filters on the payload).
	if m := matcherForCommand(config.Hooks["Notification"], "ao hooks claude-code notification"); m != nil {
		t.Fatalf("Notification matcher = %v, want none", m)
	}
	if m := matcherForCommand(config.Hooks["SessionEnd"], "ao hooks claude-code session-end"); m != nil {
		t.Fatalf("SessionEnd matcher = %v, want none", m)
	}
	// A turn ended by an API error fires StopFailure instead of Stop. It must
	// be installed for every error type (no matcher), or such a turn leaves
	// the session active.
	if got := countClaudeHookCommand(config.Hooks["StopFailure"], "ao hooks claude-code stop-failure"); got != 1 {
		t.Fatalf("StopFailure command count = %d, want 1: %#v", got, config.Hooks["StopFailure"])
	}
	if m := matcherForCommand(config.Hooks["StopFailure"], "ao hooks claude-code stop-failure"); m != nil {
		t.Fatalf("StopFailure matcher = %v, want none", m)
	}
}

func TestGetAgentHooksMigratesSessionStartMatcher(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	workspace := t.TempDir()
	settingsPath := filepath.Join(workspace, ".claude", "settings.local.json")
	if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
		t.Fatal(err)
	}
	// Workspaces installed before #4122 registered SessionStart only under
	// "startup". Reconcile must move the AO command onto the broader matcher
	// without duplicating it or dropping a user's own startup hook.
	existing := `{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"ao hooks claude-code session-start","timeout":30},{"type":"command","command":"custom startup hook","timeout":5}]}]}}`
	if err := os.WriteFile(settingsPath, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := p.GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace}); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Hooks map[string][]hooksjson.MatcherGroup `json:"hooks"`
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	groups := config.Hooks["SessionStart"]
	if m := matcherForCommand(groups, "ao hooks claude-code session-start"); m == nil || *m != "startup|resume|clear|compact|fork" {
		t.Fatalf("SessionStart matcher = %v, want startup|resume|clear|compact|fork", m)
	}
	if got := countClaudeHookCommand(groups, "ao hooks claude-code session-start"); got != 1 {
		t.Fatalf("session-start command count = %d, want 1 in %#v", got, groups)
	}
	if got := countClaudeHookCommand(groups, "custom startup hook"); got != 1 {
		t.Fatalf("custom startup hook count = %d, want 1 in %#v", got, groups)
	}
}

func TestUninstallHooksRemovesClaudeHooks(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	workspace := t.TempDir()
	settingsPath := filepath.Join(workspace, ".claude", "settings.local.json")

	ctx := context.Background()
	cfg := ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "sess-1", WorkspacePath: workspace}

	// Pre-seed a user's own Stop hook + an unrelated setting; both must survive.
	if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
		t.Fatal(err)
	}
	existing := `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"my own stop hook","timeout":5}]}]},"permissions":{"defaultMode":"plan"}}`
	if err := os.WriteFile(settingsPath, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := p.GetAgentHooks(ctx, cfg); err != nil {
		t.Fatal(err)
	}
	if installed, err := p.AreHooksInstalled(ctx, workspace); err != nil || !installed {
		t.Fatalf("AreHooksInstalled after install = (%v, %v), want (true, nil)", installed, err)
	}

	if err := p.UninstallHooks(ctx, workspace); err != nil {
		t.Fatal(err)
	}
	if installed, err := p.AreHooksInstalled(ctx, workspace); err != nil || installed {
		t.Fatalf("AreHooksInstalled after uninstall = (%v, %v), want (false, nil)", installed, err)
	}

	data, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Hooks       map[string][]hooksjson.MatcherGroup `json:"hooks"`
		Permissions json.RawMessage                     `json:"permissions"`
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	// No managed command survives; the SessionStart/UserPromptSubmit events,
	// which held only AO hooks, are removed entirely.
	for _, spec := range claudeManagedHooks {
		if got := countClaudeHookCommand(config.Hooks[spec.Event], spec.Command); got != 0 {
			t.Fatalf("%s command %q count = %d after uninstall, want 0", spec.Event, spec.Command, got)
		}
	}
	// The user's own Stop hook and unrelated settings are preserved.
	if countClaudeHookCommand(config.Hooks["Stop"], "my own stop hook") != 1 {
		t.Fatalf("user Stop hook not preserved: %#v", config.Hooks["Stop"])
	}
	if len(config.Permissions) == 0 {
		t.Fatalf("unrelated settings clobbered: %s", data)
	}

	// Uninstall is idempotent: a second call is a clean no-op.
	if err := p.UninstallHooks(ctx, workspace); err != nil {
		t.Fatalf("second uninstall: %v", err)
	}
}

func TestGetAgentHooksChatModeOmitsTUIHooksAndReconcilesModeSwitches(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	workspace := t.TempDir()
	settingsDir := filepath.Join(workspace, ".claude")
	if err := os.MkdirAll(settingsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(settingsDir, "settings.local.json")
	existing := `{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"my own prompt hook","timeout":5}]}]},"permissions":{"defaultMode":"plan"}}`
	if err := os.WriteFile(settingsPath, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	readHooks := func() map[string][]hooksjson.MatcherGroup {
		t.Helper()
		data, err := os.ReadFile(settingsPath)
		if err != nil {
			t.Fatal(err)
		}
		var config struct {
			Hooks       map[string][]hooksjson.MatcherGroup `json:"hooks"`
			Permissions json.RawMessage                     `json:"permissions"`
		}
		if err := json.Unmarshal(data, &config); err != nil {
			t.Fatal(err)
		}
		if len(config.Permissions) == 0 {
			t.Fatalf("unrelated settings clobbered: %s", data)
		}
		return config.Hooks
	}

	ctx := context.Background()
	chatCfg := ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "sess-1", WorkspacePath: workspace, ChatMode: true}
	tuiCfg := ports.WorkspaceHookConfig{DataDir: t.TempDir(), SessionID: "sess-1", WorkspacePath: workspace, ChatMode: false}

	omittedInChat := []string{
		"SessionStart",
		"UserPromptSubmit",
		"PermissionRequest",
		"Stop",
		"StopFailure",
		"Notification",
		"SubagentStart",
		"SessionEnd",
	}
	keptInChat := []struct {
		event   string
		command string
		matcher *string
	}{
		{event: "PreToolUse", command: claudeHookCommandPrefix + "pre-tool-use", matcher: &claudeArtifactToolMatcher},
		{event: "PostToolUse", command: claudeHookCommandPrefix + "post-tool-use"},
		{event: "PostToolUseFailure", command: claudeHookCommandPrefix + "post-tool-use-failure"},
		{event: "SubagentStop", command: claudeHookCommandPrefix + "subagent-stop"},
	}

	assertChatHooks := func(stage string) {
		t.Helper()
		hooks := readHooks()
		for _, event := range omittedInChat {
			for _, group := range hooks[event] {
				for _, entry := range group.Hooks {
					if strings.HasPrefix(entry.Command, claudeHookCommandPrefix) {
						t.Fatalf("%s: unexpected AO hook under %s: %#v", stage, event, entry)
					}
				}
			}
		}
		for _, want := range keptInChat {
			if got := countClaudeHookCommand(hooks[want.event], want.command); got != 1 {
				t.Fatalf("%s: %s command %q count = %d, want 1", stage, want.event, want.command, got)
			}
			gotMatcher := matcherForCommand(hooks[want.event], want.command)
			if want.matcher == nil {
				if gotMatcher != nil {
					t.Fatalf("%s: %s matcher = %q, want none", stage, want.event, *gotMatcher)
				}
			} else if gotMatcher == nil || *gotMatcher != *want.matcher {
				t.Fatalf("%s: %s matcher = %v, want %q", stage, want.event, gotMatcher, *want.matcher)
			}
		}
		if countClaudeHookCommand(hooks["UserPromptSubmit"], "my own prompt hook") != 1 {
			t.Fatalf("%s: user UserPromptSubmit hook not preserved: %#v", stage, hooks["UserPromptSubmit"])
		}
	}

	if err := p.GetAgentHooks(ctx, chatCfg); err != nil {
		t.Fatal(err)
	}
	assertChatHooks("chat")
	if installed, err := p.AreHooksInstalled(ctx, workspace); err != nil || !installed {
		t.Fatalf("AreHooksInstalled in chat mode = (%v, %v), want (true, nil)", installed, err)
	}

	if err := p.GetAgentHooks(ctx, tuiCfg); err != nil {
		t.Fatal(err)
	}
	hooks := readHooks()
	for _, spec := range claudeManagedHooks {
		if got := countClaudeHookCommand(hooks[spec.Event], spec.Command); got != 1 {
			t.Fatalf("chat->tui: %s command %q count = %d, want 1", spec.Event, spec.Command, got)
		}
	}
	if m := matcherForCommand(hooks["PreToolUse"], claudeHookCommandPrefix+"pre-tool-use"); m != nil {
		t.Fatalf("chat->tui: PreToolUse matcher = %q, want none", *m)
	}

	if err := p.GetAgentHooks(ctx, chatCfg); err != nil {
		t.Fatal(err)
	}
	assertChatHooks("tui->chat")
}

func TestUninstallHooksNoSettingsFile(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	workspace := t.TempDir()
	if err := p.UninstallHooks(context.Background(), workspace); err != nil {
		t.Fatalf("uninstall with no settings file: %v", err)
	}
	if installed, err := p.AreHooksInstalled(context.Background(), workspace); err != nil || installed {
		t.Fatalf("AreHooksInstalled = (%v, %v), want (false, nil)", installed, err)
	}
}

func TestSessionInfoReadsHookMetadata(t *testing.T) {
	info, ok, err := (&Plugin{resolvedBinary: "claude"}).SessionInfo(context.Background(), ports.SessionRef{
		WorkspacePath: "/some/path",
		Metadata: map[string]string{
			ports.MetadataKeyAgentSessionID: "claude-native-1",
			ports.MetadataKeyTitle:          "Fix login redirect",
			ports.MetadataKeySummary:        "Updated the auth callback and tests.",
			"ignored":                       "not returned",
		},
	})
	if err != nil || !ok {
		t.Fatalf("SessionInfo = (ok=%v, err=%v), want ok", ok, err)
	}
	if info.AgentSessionID != "claude-native-1" {
		t.Fatalf("AgentSessionID = %q", info.AgentSessionID)
	}
	if info.Title != "Fix login redirect" {
		t.Fatalf("Title = %q", info.Title)
	}
	if info.Summary != "Updated the auth callback and tests." {
		t.Fatalf("Summary = %q", info.Summary)
	}
	if info.Metadata != nil {
		t.Fatalf("Metadata = %#v, want nil for Claude", info.Metadata)
	}
}

func TestSessionInfoFalseWhenNoHookMetadata(t *testing.T) {
	info, ok, err := (&Plugin{resolvedBinary: "claude"}).SessionInfo(context.Background(), ports.SessionRef{
		WorkspacePath: "/some/path",
		Metadata:      map[string]string{},
	})
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if ok {
		t.Fatalf("ok = true, want false")
	}
	if !reflect.DeepEqual(info, ports.SessionInfo{}) {
		t.Fatalf("info = %#v, want zero", info)
	}
}

// countClaudeHookCommand counts how many hook entries under one event register
// the given command — used to prove no duplicate AO hooks.
func countClaudeHookCommand(groups []hooksjson.MatcherGroup, command string) int {
	count := 0
	for _, group := range groups {
		for _, hook := range group.Hooks {
			if hook.Command == command {
				count++
			}
		}
	}
	return count
}

// matcherForCommand returns the matcher on the group that registers the given
// command (nil if the group has no matcher).
func matcherForCommand(groups []hooksjson.MatcherGroup, command string) *string {
	for _, group := range groups {
		for _, hook := range group.Hooks {
			if hook.Command == command {
				return group.Matcher
			}
		}
	}
	return nil
}

func TestGetRestoreCommandReadsAgentSessionID(t *testing.T) {
	cmd, ok, err := (&Plugin{resolvedBinary: "claude"}).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Permissions: ports.PermissionModeBypassPermissions,
		Prompt:      "continue from AO",
		Session: ports.SessionRef{
			ID:       "sess-r",
			Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "claude-native-1"},
		},
	})
	if err != nil || !ok {
		t.Fatalf("restore = (ok=%v, err=%v), want ok", ok, err)
	}
	// The hook-captured native id wins over the derived fallback.
	want := []string{"claude", "--permission-mode", "bypassPermissions", "--settings", bypassNudgeGuard, "--resume", "claude-native-1", "--", "continue from AO"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetRestoreCommandAppendsConfiguredModelAndEffort(t *testing.T) {
	// The caller's per-session tuning must reach native resume (#3218).
	cmd, ok, err := (&Plugin{resolvedBinary: "claude"}).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Config:      ports.AgentConfig{Model: "  claude-opus-4-5  ", Effort: "  high  "},
		Permissions: ports.PermissionModeBypassPermissions,
		Session: ports.SessionRef{
			ID:       "sess-r",
			Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "claude-native-1"},
		},
	})
	if err != nil || !ok {
		t.Fatalf("restore = (ok=%v, err=%v), want ok", ok, err)
	}
	want := []string{"claude", "--permission-mode", "bypassPermissions", "--settings", bypassNudgeGuard, "--model", "claude-opus-4-5", "--effort", "high", "--resume", "claude-native-1"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetRestoreCommandOmitsBlankConfiguredModel(t *testing.T) {
	cmd, ok, err := (&Plugin{resolvedBinary: "claude"}).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Config:      ports.AgentConfig{Model: "   "},
		Permissions: ports.PermissionModeBypassPermissions,
		Session: ports.SessionRef{
			ID:       "sess-r",
			Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "claude-native-1"},
		},
	})
	if err != nil || !ok {
		t.Fatalf("restore = (ok=%v, err=%v), want ok", ok, err)
	}
	want := []string{"claude", "--permission-mode", "bypassPermissions", "--settings", bypassNudgeGuard, "--resume", "claude-native-1"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetRestoreCommandReappendsSystemPrompt(t *testing.T) {
	// --resume rebuilds the system prompt from flags, so standing instructions
	// (e.g. the orchestrator role) must be re-appended on restore.
	cmd, ok, err := (&Plugin{resolvedBinary: "claude"}).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Permissions:  ports.PermissionModeBypassPermissions,
		SystemPrompt: "You are an orchestrator.",
		Session: ports.SessionRef{
			ID:       "sess-r",
			Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "claude-native-1"},
		},
	})
	if err != nil || !ok {
		t.Fatalf("restore = (ok=%v, err=%v), want ok", ok, err)
	}
	want := []string{"claude", "--permission-mode", "bypassPermissions", "--settings", bypassNudgeGuard, "--append-system-prompt", "You are an orchestrator.", "--resume", "claude-native-1"}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetRestoreCommandReappendsSystemPromptFromFile(t *testing.T) {
	promptFile := filepath.Join(t.TempDir(), "system.md")
	if err := os.WriteFile(promptFile, []byte("file instructions\n"), 0600); err != nil {
		t.Fatal(err)
	}

	cmd, ok, err := (&Plugin{resolvedBinary: "claude"}).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Permissions:      ports.PermissionModeBypassPermissions,
		Prompt:           "continue from AO",
		SystemPrompt:     "inline fallback",
		SystemPromptFile: promptFile,
		Session: ports.SessionRef{
			ID:       "sess-r",
			Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "claude-native-1"},
		},
	})
	if err != nil || !ok {
		t.Fatalf("restore = (ok=%v, err=%v), want ok", ok, err)
	}
	want := []string{
		"claude", "--permission-mode", "bypassPermissions", "--settings", bypassNudgeGuard,
		"--append-system-prompt-file", promptFile,
		"--resume", "claude-native-1",
		"--", "continue from AO",
	}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetRestoreCommandRejectsNonRegularSystemPromptFile(t *testing.T) {
	_, ok, err := (&Plugin{resolvedBinary: "claude"}).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		SystemPromptFile: t.TempDir(),
		Session: ports.SessionRef{
			Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "claude-native-1"},
		},
	})
	if err == nil || ok {
		t.Fatalf("restore = (ok=%v, err=%v), want non-regular-file error", ok, err)
	}
}

func TestGetRestoreCommandFallsBackToDerivedUUID(t *testing.T) {
	// No agentSessionId captured (pre-hook session) → derive deterministically
	// from the AO session id, the explicit fallback.
	cmd, ok, err := (&Plugin{resolvedBinary: "claude"}).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Permissions: ports.PermissionModeBypassPermissions,
		Session:     ports.SessionRef{ID: "sess-r"},
	})
	if err != nil || !ok {
		t.Fatalf("restore = (ok=%v, err=%v), want ok", ok, err)
	}
	want := []string{"claude", "--permission-mode", "bypassPermissions", "--settings", bypassNudgeGuard, "--resume", claudeSessionUUID("sess-r")}
	if !reflect.DeepEqual(cmd, want) {
		t.Fatalf("restore cmd\nwant: %#v\n got: %#v", want, cmd)
	}
}

func TestGetRestoreCommandFalseWithoutSessionID(t *testing.T) {
	cases := []struct {
		name string
		ref  ports.SessionRef
	}{
		{"empty ref", ports.SessionRef{}},
		{"blank agent session, no id", ports.SessionRef{Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "   "}}},
		{"workspace path only", ports.SessionRef{WorkspacePath: "/some/path"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cmd, ok, err := (&Plugin{resolvedBinary: "claude"}).GetRestoreCommand(context.Background(),
				ports.RestoreConfig{Permissions: ports.PermissionModeBypassPermissions, Session: tc.ref})
			if err != nil || ok || cmd != nil {
				t.Fatalf("restore = (%#v, %v, %v), want (nil,false,nil)", cmd, ok, err)
			}
		})
	}
}

func TestGetLaunchCommandAppliesAgentConfig(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Config: ports.AgentConfig{
			Model:       "claude-opus-4-5",
			Permissions: ports.PermissionModeAcceptEdits,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !containsSubsequence(cmd, []string{"--model", "claude-opus-4-5"}) {
		t.Fatalf("command %#v missing --model flag", cmd)
	}
	if !containsSubsequence(cmd, []string{"--permission-mode", "acceptEdits"}) {
		t.Fatalf("command %#v missing config-driven permission mode", cmd)
	}
}

func TestGetLaunchCommandExplicitPermissionsOverrideConfig(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Permissions: ports.PermissionModeBypassPermissions,
		Config:      ports.AgentConfig{Permissions: ports.PermissionModeAcceptEdits},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !containsSubsequence(cmd, []string{"--permission-mode", "bypassPermissions"}) {
		t.Fatalf("explicit Permissions should win; got %#v", cmd)
	}
}

func TestGetLaunchCommandRejectsInvalidConfig(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	if _, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Config: ports.AgentConfig{Permissions: "yolo"},
	}); err == nil {
		t.Fatal("expected error for invalid permission mode")
	}
}

func TestManifestID(t *testing.T) {
	if got := New().Manifest().ID; got != "claude-code" {
		t.Fatalf("manifest id = %q, want claude-code", got)
	}
}

func TestEnsureWorkspaceTrustedCreatesEntry(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, ".claude.json")
	// Seed an existing config with another project + a top-level key, to
	// prove we preserve unrelated state.
	seed := `{"userID":"abc","projects":{"/existing/proj":{"hasTrustDialogAccepted":true,"lastCost":1.5}}}`
	if err := os.WriteFile(cfgPath, []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}

	work := "/Users/me/.ao/worktrees/01ABC"
	if err := ensureWorkspaceTrusted(cfgPath, work); err != nil {
		t.Fatalf("ensureWorkspaceTrusted: %v", err)
	}

	root := readJSON(t, cfgPath)
	projects := root["projects"].(map[string]any)

	// New entry trusted.
	newEntry := projects[work].(map[string]any)
	if newEntry["hasTrustDialogAccepted"] != true {
		t.Fatalf("new entry not trusted: %#v", newEntry)
	}
	// Existing project preserved (including its other fields).
	existing := projects["/existing/proj"].(map[string]any)
	if existing["hasTrustDialogAccepted"] != true || existing["lastCost"].(float64) != 1.5 {
		t.Fatalf("existing project clobbered: %#v", existing)
	}
	// Top-level key preserved.
	if root["userID"] != "abc" {
		t.Fatalf("top-level key clobbered: %#v", root["userID"])
	}
}

func TestEnsureWorkspaceTrustedNormalizesWindowsProjectKey(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, ".claude.json")
	if err := os.WriteFile(cfgPath, []byte(`{"projects":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	const workspacePath = `D:\dev\agent-orchestrator\.ao\worktrees\demo\worker-1`
	const wantKey = `D:/dev/agent-orchestrator/.ao/worktrees/demo/worker-1`
	if err := ensureWorkspaceTrustedForOS(cfgPath, workspacePath, "windows"); err != nil {
		t.Fatalf("ensureWorkspaceTrustedForOS: %v", err)
	}

	root := readJSON(t, cfgPath)
	projects := root["projects"].(map[string]any)
	entry, ok := projects[wantKey].(map[string]any)
	if !ok || entry["hasTrustDialogAccepted"] != true {
		t.Fatalf("forward-slash trust entry = %#v, want accepted entry", projects[wantKey])
	}
	if _, exists := projects[workspacePath]; exists {
		t.Fatalf("unexpected backslash-keyed trust entry: %#v", projects[workspacePath])
	}
}

func TestEnsureWorkspaceTrustedLeavesNonWindowsProjectKeyUnchanged(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, ".claude.json")
	if err := os.WriteFile(cfgPath, []byte(`{"projects":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	const workspacePath = `/worktrees/project\with-backslash`
	if err := ensureWorkspaceTrustedForOS(cfgPath, workspacePath, "linux"); err != nil {
		t.Fatalf("ensureWorkspaceTrustedForOS: %v", err)
	}

	root := readJSON(t, cfgPath)
	projects := root["projects"].(map[string]any)
	entry, ok := projects[workspacePath].(map[string]any)
	if !ok || entry["hasTrustDialogAccepted"] != true {
		t.Fatalf("unchanged trust entry = %#v, want accepted entry", projects[workspacePath])
	}
}

func TestEnsureWorkspaceTrustedIsIdempotentAndNoWriteWhenAlreadyTrusted(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, ".claude.json")
	work := "/w"
	if err := os.WriteFile(cfgPath, []byte(`{"projects":{"/w":{"hasTrustDialogAccepted":true}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	info1, err := os.Stat(cfgPath)
	if err != nil {
		t.Fatal(err)
	}

	if err := ensureWorkspaceTrusted(cfgPath, work); err != nil {
		t.Fatalf("ensureWorkspaceTrusted: %v", err)
	}

	// Already trusted → no rewrite → mtime unchanged.
	info2, err := os.Stat(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	if !info1.ModTime().Equal(info2.ModTime()) {
		t.Fatal("expected no rewrite when already trusted")
	}
}

func TestEnsureWorkspaceTrustedCreatesMissingConfig(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, ".claude.json") // does not exist yet
	work := "/fresh/worktree"

	if err := ensureWorkspaceTrusted(cfgPath, work); err != nil {
		t.Fatalf("ensureWorkspaceTrusted: %v", err)
	}

	root := readJSON(t, cfgPath)
	projects := root["projects"].(map[string]any)
	entry := projects[work].(map[string]any)
	if entry["hasTrustDialogAccepted"] != true {
		t.Fatalf("entry not trusted in freshly-created config: %#v", entry)
	}
}

func TestEnsureWorkspaceTrustedRefusesZeroByteConfig(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, ".claude.json")
	// Simulate catching some other writer mid-truncate: the file exists
	// but reads back as zero bytes.
	if err := os.WriteFile(cfgPath, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}

	err := ensureWorkspaceTrusted(cfgPath, "/some/worktree")
	if err == nil {
		t.Fatal("expected error for zero-byte config, got nil")
	}

	data, readErr := os.ReadFile(cfgPath)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if len(data) != 0 {
		t.Fatalf("zero-byte config must not be overwritten; got %d bytes: %s", len(data), data)
	}
}

func readJSON(t *testing.T, path string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	return m
}

func TestGetLaunchCommandEmitsToolAllowlist(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}

	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		AllowedTools:    []string{"Read", "Grep", "Bash(git diff:*)"},
		DisallowedTools: []string{"Edit", "Write", "Bash(git push:*)"},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Each list is one comma-joined value so a rule with spaces stays intact.
	if !containsSubsequence(cmd, []string{"--allowedTools", "Read,Grep,Bash(git diff:*)"}) {
		t.Fatalf("missing joined --allowedTools value; got %#v", cmd)
	}
	if !containsSubsequence(cmd, []string{"--disallowedTools", "Edit,Write,Bash(git push:*)"}) {
		t.Fatalf("missing joined --disallowedTools value; got %#v", cmd)
	}
}

func TestGetLaunchCommandOmitsToolFlagsWhenUnset(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}

	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{Prompt: "do it"})
	if err != nil {
		t.Fatal(err)
	}
	if contains(cmd, "--allowedTools") || contains(cmd, "--disallowedTools") {
		t.Fatalf("unrestricted launch should emit no tool flags; got %#v", cmd)
	}
}

func TestComposerIsEmptyUsesClaudePromptMarker(t *testing.T) {
	plugin := &Plugin{}
	if !plugin.ComposerIsEmpty("\x1b[39m❯\u00a0") {
		t.Fatal("blank Claude composer was not recognized")
	}
	rule := "\x1b[38;5;244m" + strings.Repeat("─", 48) + "\x1b[39m"
	footer := "\x1b[38;5;220mUpdate available!\x1b[39m\n\x1b[38;5;211m⏵⏵ bypass permissions on\x1b[39m"
	if !plugin.ComposerIsEmpty(rule + "\n\x1b[39m❯\u00a0\x1b[7m \x1b[0m\n" + rule + "\n" + footer) {
		t.Fatal("blank bordered Claude composer above status footer was not recognized")
	}
}

func TestInspectTerminalSurfaceSeparatesClaudeWorkFromComposer(t *testing.T) {
	plugin := &Plugin{}
	rule := "\x1b[38;5;244m" + strings.Repeat("─", 48) + "\x1b[39m"
	tests := []struct {
		name       string
		output     string
		wantWork   ports.TerminalSurfaceWorkState
		wantEditor ports.TerminalComposerState
	}{
		{
			name:       "idle empty composer",
			output:     rule + "\n\x1b[39m❯\u00a0\x1b[7m \x1b[0m\n" + rule + "\n⏵⏵ bypass permissions on",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name:       "idle draft",
			output:     rule + "\n❯ keep this draft\n" + rule + "\n⏵⏵ bypass permissions on",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerDraft,
		},
		{
			name:       "active wording inside draft is not current chrome",
			output:     rule + "\n❯ quote ✶ Generating… (esc to interrupt · 2s)\n" + rule + "\n⏵⏵ bypass permissions on",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerDraft,
		},
		{
			name:       "active with empty composer",
			output:     "✶ Generating… (esc to interrupt · 2s)\n" + rule + "\n❯\n" + rule,
			wantWork:   ports.TerminalSurfaceWorkActive,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name: "active with interrupt hint in footer",
			output: "✻ Computing… (24s · ↓ 114 tokens)\n" + rule + "\n❯\n" + rule +
				"\n⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents",
			wantWork:   ports.TerminalSurfaceWorkActive,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name: "spinner transcript above idle composer without active footer",
			output: "✻ Computing… (24s · ↓ 114 tokens)\n" + rule + "\n❯\n" + rule +
				"\n⏵⏵ auto mode on (shift+tab to cycle) · ← for agents",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name:       "a draft longer than the lookback",
			output:     rule + "\n❯ one\n" + strings.Repeat("  more\n", 12) + rule + "\n⏵⏵ bypass permissions on",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerDraft,
		},
		{
			name: "folder trust question",
			output: rule + "\n Trust this repository?\n\n /repos/app\n\n Files here can run code without asking.\n\n \x1b[34m❯ No, exit\x1b[39m\n   Yes, I trust this repository\n\n" +
				" enter to confirm · esc to cancel\n",
			wantWork:   ports.TerminalSurfaceWorkWaitingInput,
			wantEditor: ports.TerminalComposerUnknown,
		},
		{
			name:       "permission dialog",
			output:     "Do you want to proceed?\n❯ 1. Yes\n  2. No\nPress enter to confirm",
			wantWork:   ports.TerminalSurfaceWorkBlocked,
			wantEditor: ports.TerminalComposerUnknown,
		},
		{
			name: "permission dialog with provider-specific question and modern footer",
			output: "Claude wants to run Bash\n" +
				"❯ 1. Yes\n" +
				"  2. No\n" +
				"Esc to cancel · Tab to amend",
			wantWork:   ports.TerminalSurfaceWorkBlocked,
			wantEditor: ports.TerminalComposerUnknown,
		},
		{
			name: "permission dialog with a non-first selected option",
			output: "Claude wants to run Bash\n" +
				"  1. Yes\n" +
				"❯ 2. No\n" +
				"Esc to cancel · Tab to amend",
			wantWork:   ports.TerminalSurfaceWorkBlocked,
			wantEditor: ports.TerminalComposerUnknown,
		},
		{
			name: "permissions menu without a selected prompt marker",
			output: "❯ /permissions\n" + rule + "\n" +
				"  Permissions  Recently denied   Allow   Ask   Deny   Workspace\n\n" +
				"  Claude Code won't ask before using allowed tools.\n" +
				"  ╭───────────────────────────────────────────────╮\n" +
				"  │ ⌕ Search…                                     │\n" +
				"  ╰───────────────────────────────────────────────╯\n\n" +
				"    1. Add a new rule…\n\n" +
				"  ←/→ to switch · ↓ to select · Esc to cancel",
			wantWork:   ports.TerminalSurfaceWorkBlocked,
			wantEditor: ports.TerminalComposerUnknown,
		},
		{
			name: "completed permissions menu above current composer is not blocked",
			output: "  ╭─── Search… ───╮\n" +
				"  │ ⌕ Search… │\n" +
				"  ╰────────────╯\n" +
				"    1. Add a new rule…\n" +
				"  ←/→ to switch · ↓ to select · Esc to cancel\n" +
				rule + "\n❯\u00a0\x1b[7m \x1b[0m\n" + rule + "\n⏵⏵ auto mode on",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name: "completed permission menu above the current composer is not blocked",
			output: "Claude wanted to run Bash\n" +
				"❯ 1. Yes\n" +
				"  2. No\n" +
				"Esc to cancel · Tab to amend\n" + rule + "\n❯\u00a0\x1b[7m \x1b[0m\n" + rule,
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name: "permission wording in completed response is not current chrome",
			output: "The command asked: Do you want to proceed?\n" +
				"It then said: Press enter to confirm.\n" + rule + "\n❯\u00a0\x1b[7m \x1b[0m\n" + rule + "\n⏵⏵ bypass permissions on",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name: "interrupt wording in completed response is not active chrome",
			output: "The status previously read esc to interrupt while the command ran.\n" +
				rule + "\n❯\u00a0\x1b[7m \x1b[0m\n" + rule + "\n⏵⏵ bypass permissions on",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name: "old active row separated from composer is not current chrome",
			output: "✶ Generating… (esc to interrupt · 2s)\nThe work finished.\n" +
				rule + "\n❯\u00a0\x1b[7m \x1b[0m\n" + rule + "\n⏵⏵ bypass permissions on",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			name: "transcript marker is outside current surface",
			output: "Earlier output mentioned esc to interrupt\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n" +
				"❯\u00a0",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := plugin.InspectTerminalSurface(tt.output)
			if got.Work != tt.wantWork || got.Composer != tt.wantEditor {
				t.Fatalf("InspectTerminalSurface() = %+v, want work=%v composer=%v", got, tt.wantWork, tt.wantEditor)
			}
		})
	}
}

// Fixtures captured from Claude Code 2.1.273 during a real drain failure
// (issue #5482): the composer is empty, but Claude paints a multi-line
// non-dim statusline below the lower rule and transient non-dim chrome
// between the rules. Provider chrome must never read as a human draft.
func TestInspectTerminalSurfaceClaude273DoesNotReadChromeAsDraft(t *testing.T) {
	plugin := &Plugin{}
	rule := "\x1b[38;2;136;136;136m" + strings.Repeat("─", 118) + "\x1b[m"
	tests := []struct {
		name       string
		output     string
		wantWork   ports.TerminalSurfaceWorkState
		wantEditor ports.TerminalComposerState
	}{
		{
			name: "idle empty composer above a multi-line provider statusline",
			output: "  \x1b[38;2;153;153;153m40100 tokens\x1b[39m\n" +
				rule + "\n\x1b[39m❯ \x1b[7m \x1b[0m\n" + rule + "\n" +
				"  glm-5.3 low 40.1k [Rate limited]\n" +
				"  cwd: /Users/example/worktree\n" +
				"  ⏵⏵ auto mode on (shift+tab to cycle)",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			// Mismatched rules make the boxed layout unknown, but the footer-free
			// fallback still closes the composer at the rule below the prompt:
			// the statusline below it is provider chrome, not a draft.
			name: "unmatched composer rules do not read status chrome as draft",
			output: "\x1b[38;5;244m" + strings.Repeat("─", 48) + "\x1b[39m\n" +
				"\x1b[39m❯ \x1b[7m \x1b[0m\n" +
				strings.Repeat("─", 24) + "\n" +
				"  glm-5.3 low 40.1k [Rate limited]",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			// Captured live from a stuck session: a bare default-styled
			// "Claude Code" product label sits on the composer prompt row
			// between matching rules. It is provider chrome, not a draft.
			name: "provider product label on the prompt row is not a draft",
			output: rule + "\n❯  Claude Code\n" + rule + "\n" +
				"  glm-5.3 low 40.1k [Rate limited]\n" +
				"  cwd: /Users/example/worktree\n" +
				"  ⏵⏵ auto mode on (shift+tab to cycle)",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerEmpty,
		},
		{
			// The same label followed by real typed text stays a draft.
			name: "human text after the label is still a draft",
			output: rule + "\n❯  Claude Code review please\n" + rule + "\n" +
				"  ⏵⏵ auto mode on (shift+tab to cycle)",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerDraft,
		},
		{
			name: "a draft below an earlier grey hint is still a draft",
			output: "❯ \x1b[38;2;95;95;95mTry \"fix lint errors\"\x1b[39m\n" + strings.Repeat("─", 48) + "\n❯ keep this draft\n" + strings.Repeat("─", 48) + "\n" +
				"  ⏵⏵ auto mode on (shift+tab to cycle)",
			wantWork:   ports.TerminalSurfaceWorkIdle,
			wantEditor: ports.TerminalComposerDraft,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := plugin.InspectTerminalSurface(tt.output)
			if got.Work != tt.wantWork || got.Composer != tt.wantEditor {
				t.Fatalf("InspectTerminalSurface() = %+v, want work=%v composer=%v", got, tt.wantWork, tt.wantEditor)
			}
		})
	}
}

// The unsent text moves to the chat, so it must come back as typed, or not at all when the screen hides part of it.
func TestInspectTerminalSurfaceReadsTheDraft(t *testing.T) {
	rule := strings.Repeat("─", 24)
	for name, tc := range map[string]struct{ composer, want string }{
		"one row":           {"❯ keep this", "keep this"},
		"wrapped rows":      {"❯ please keep all of\n  these words", "please keep all of these words"},
		"wrapped early":     {"❯ keep every single\n  one", "keep every single one"},
		"a full row":        {"❯ keep every one of ab\n  cd", "keep every one of ab cd"},
		"a word cut in two": {"❯ abcdefghijklmnopqrst\n  uvwxyz", "abcdefghijklmnopqrstuvwxyz"},
		"new lines":         {"❯ one\n  two\n\n    three", "one\ntwo\n\n  three"},
		"a collapsed paste": {"❯ see [Pasted text #1 +20 lines]", ""},
		"only a suggestion": {"❯ \x1b[2mTry this\x1b[22m", ""},
		"a grey suggestion": {"❯\u00a0\x1b[38;2;95;95;95mDeploy the docs\x1b[m", ""},
		"a colored command": {"❯\u00a0run \x1b[38;2;76;76;238m/model\x1b[m \x1b[38;2;95;95;95m[name]\x1b[39m now", "run /model  now"},
	} {
		t.Run(name, func(t *testing.T) {
			got := (&Plugin{}).InspectTerminalSurface("earlier\n" + rule + "\n" + tc.composer + "\n" + rule + "\n⏵⏵ auto mode on")
			if got.Draft != tc.want {
				t.Fatalf("draft = %q, want %q", got.Draft, tc.want)
			}
		})
	}
}

func contains(values []string, needle string) bool {
	for _, v := range values {
		if v == needle {
			return true
		}
	}
	return false
}

func containsSubsequence(values, needle []string) bool {
	if len(needle) == 0 {
		return true
	}
	for start := 0; start+len(needle) <= len(values); start++ {
		ok := true
		for i, w := range needle {
			if values[start+i] != w {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

// bypassNudgeGuard is the per-session flag settings of a bypassPermissions
// launch: the defaultMode that keeps Claude's auto-mode default dialog out, and
// the accepted bypass-permissions confirmation no one answers in AO (#6484).
const bypassNudgeGuard = `{"permissions":{"defaultMode":"bypassPermissions"},"skipDangerousModePermissionPrompt":true}`

// An explicit AO permission mode also rides as the flag-settings defaultMode,
// which suppresses Claude's "Make auto mode your default permission mode?"
// dialog for this session only. The default mode passes neither: its starting
// mode stays Claude's own resolution from the user's settings.
func TestLaunchAndRestoreGuardAutoDefaultNudgePerSession(t *testing.T) {
	tests := []struct {
		permission ports.PermissionMode
		mode       string
	}{
		{ports.PermissionModeAcceptEdits, "acceptEdits"},
		{ports.PermissionModeAuto, "auto"},
		{ports.PermissionModeBypassPermissions, "bypassPermissions"},
		{ports.PermissionModeDefault, ""},
		{"", ""},
	}
	for _, tt := range tests {
		t.Run(string(tt.permission), func(t *testing.T) {
			p := &Plugin{resolvedBinary: "claude"}
			launch, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{Permissions: tt.permission})
			if err != nil {
				t.Fatal(err)
			}
			restore, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{
				Permissions: tt.permission,
				Session: ports.SessionRef{ID: "sess-1", Metadata: map[string]string{
					ports.MetadataKeyAgentSessionID: "claude-native-1",
				}},
			})
			if err != nil || !ok {
				t.Fatalf("restore: ok=%v err=%v", ok, err)
			}
			for name, cmd := range map[string][]string{"launch": launch, "restore": restore} {
				if tt.mode == "" {
					if contains(cmd, "--settings") || contains(cmd, "--permission-mode") {
						t.Fatalf("%s %#v: default mode must defer to Claude's settings", name, cmd)
					}
					continue
				}
				guard := `{"permissions":{"defaultMode":"` + tt.mode + `"}}`
				if tt.mode == "bypassPermissions" {
					// Bypass also skips Claude's one-time confirmation, which no one
					// answers in an AO terminal (#6484); no other mode sets it.
					guard = bypassNudgeGuard
				}
				if !containsSubsequence(cmd, []string{"--permission-mode", tt.mode, "--settings", guard}) {
					t.Fatalf("%s %#v: missing --permission-mode %s with --settings %s", name, cmd, tt.mode, guard)
				}
			}
		})
	}
}

// The session's launch settings and the dialog guard go in one --settings
// flag, so neither is dropped for the other.
func TestLaunchSettingsShareOneSettingsFlagWithTheNudgeGuard(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
		Permissions: ports.PermissionModeBypassPermissions,
		Config:      ports.AgentConfig{Launch: domain.AgentLaunchOptions{Ultracode: true, AutoCompactWindow: "1m"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	flags := 0
	for _, arg := range cmd {
		if arg == "--settings" {
			flags++
		}
	}
	want := `{"autoCompactEnabled":true,"autoCompactWindow":1000000,"permissions":{"defaultMode":"bypassPermissions"},"skipDangerousModePermissionPrompt":true,"ultracode":true}`
	if flags != 1 || !containsSubsequence(cmd, []string{"--settings", want}) {
		t.Fatalf("launch %#v: want one --settings %s", cmd, want)
	}
}

// Each compaction window choice reaches Claude Code as its token count.
func TestLaunchSettingsCarryEachAutoCompactWindow(t *testing.T) {
	p := &Plugin{resolvedBinary: "claude"}
	for window, tokens := range map[string]string{"200k": "200000", "500k": "500000", "1m": "1000000"} {
		cmd, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{
			Config: ports.AgentConfig{Launch: domain.AgentLaunchOptions{AutoCompactWindow: window}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(strings.Join(cmd, " "), `"autoCompactWindow":`+tokens) {
			t.Fatalf("%s: launch %#v, want autoCompactWindow %s", window, cmd, tokens)
		}
	}
}

// PreLaunch marks the dialog seen in the global config only for a launch in
// AO's default mode whose user settings would make Claude offer it, and never
// touches the user's settings or permission mode.
func TestPreLaunchMarksAutoDefaultNudgeSeenOnlyWhenOffered(t *testing.T) {
	tests := []struct {
		name         string
		permission   ports.PermissionMode
		projectMode  ports.PermissionMode
		userSettings string
		wantSeen     bool
	}{
		{"default mode, user pins acceptEdits", ports.PermissionModeDefault, "", `{"permissions":{"defaultMode":"acceptEdits"}}`, true},
		{"project default mode, user pins bypass", "", ports.PermissionModeDefault, `{"permissions":{"defaultMode":"bypassPermissions"}}`, true},
		{"default mode, user already auto", ports.PermissionModeDefault, "", `{"permissions":{"defaultMode":"auto"}}`, false},
		{"default mode, user has no defaultMode", ports.PermissionModeDefault, "", `{"permissions":{"allow":["Read"]}}`, false},
		{"default mode, no user settings", ports.PermissionModeDefault, "", "", false},
		{"default mode, unparsable user settings", ports.PermissionModeDefault, "", `{not json`, false},
		{"explicit mode is guarded per session", ports.PermissionModeBypassPermissions, "", `{"permissions":{"defaultMode":"acceptEdits"}}`, false},
		{"explicit project mode is guarded per session", "", ports.PermissionModeAcceptEdits, `{"permissions":{"defaultMode":"default"}}`, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("CLAUDE_CONFIG_DIR", "")
			settingsPath := filepath.Join(home, ".claude", "settings.json")
			if tt.userSettings != "" {
				if err := os.MkdirAll(filepath.Dir(settingsPath), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(settingsPath, []byte(tt.userSettings), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			configPath := filepath.Join(home, ".claude.json")
			seed := `{"userID":"abc","hasCompletedOnboarding":true,"projects":{"/existing":{"hasTrustDialogAccepted":true}}}`
			if err := os.WriteFile(configPath, []byte(seed), 0o600); err != nil {
				t.Fatal(err)
			}
			workspace := filepath.Join(home, "worktree")

			err := (&Plugin{}).PreLaunch(context.Background(), ports.LaunchConfig{
				WorkspacePath: workspace,
				Permissions:   tt.permission,
				Config:        ports.AgentConfig{Permissions: tt.projectMode},
			})
			if err != nil {
				t.Fatal(err)
			}

			var root map[string]any
			data, err := os.ReadFile(configPath)
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(data, &root); err != nil {
				t.Fatal(err)
			}
			if seen := root["hasSeenAutoDefaultNudge"] == true; seen != tt.wantSeen {
				t.Fatalf("hasSeenAutoDefaultNudge = %v, want %v", root["hasSeenAutoDefaultNudge"], tt.wantSeen)
			}
			projects := root["projects"].(map[string]any)
			if entry, _ := projects[workspace].(map[string]any); entry["hasTrustDialogAccepted"] != true {
				t.Fatalf("workspace not trusted: %v", projects)
			}
			if root["userID"] != "abc" || projects["/existing"] == nil {
				t.Fatalf("existing config dropped: %v", root)
			}
			if tt.userSettings != "" {
				after, err := os.ReadFile(settingsPath)
				if err != nil {
					t.Fatal(err)
				}
				if string(after) != tt.userSettings {
					t.Fatalf("user settings changed: %s", after)
				}
			}
		})
	}
}

// A workspace that is already trusted still gets the nudge flag, and a second
// PreLaunch with nothing left to record does not rewrite the config.
func TestPreLaunchMarksAutoDefaultNudgeSeenForTrustedWorkspace(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, ".claude.json")
	seed := `{"projects":{"/work":{"hasTrustDialogAccepted":true}}}`
	if err := os.WriteFile(configPath, []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ensureClaudeLaunchConfigForOS(configPath, "/work", true, "linux"); err != nil {
		t.Fatal(err)
	}
	first, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(first), `"hasSeenAutoDefaultNudge": true`) {
		t.Fatalf("nudge flag not recorded: %s", first)
	}
	before, err := os.Stat(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := ensureClaudeLaunchConfigForOS(configPath, "/work", true, "linux"); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) {
		t.Fatal("config rewritten although nothing changed")
	}
}

// Claude reads its settings and its global config from one directory: a
// CLAUDE_CONFIG_DIR the launch environment sets, else the daemon's, else the
// home directory (with settings in ~/.claude). A non-empty legacy .config.json
// in the config directory is preferred over the global config path.
func TestClaudeLaunchConfigPathsFollowTheLaunchConfigDir(t *testing.T) {
	home := t.TempDir()
	daemonDir := filepath.Join(t.TempDir(), "daemon-claude")
	projectDir := filepath.Join(t.TempDir(), "project-claude")
	legacyDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(legacyDir, ".config.json"), []byte(`{"projects":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	emptyLegacyDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(emptyLegacyDir, ".config.json"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name         string
		daemon       string
		env          map[string]string
		wantSettings string
		wantGlobal   string
	}{
		{"home", "", nil, filepath.Join(home, ".claude", "settings.json"), filepath.Join(home, ".claude.json")},
		{"daemon config dir", daemonDir, nil, filepath.Join(daemonDir, "settings.json"), filepath.Join(daemonDir, ".claude.json")},
		{"launch config dir wins", daemonDir, map[string]string{"CLAUDE_CONFIG_DIR": projectDir},
			filepath.Join(projectDir, "settings.json"), filepath.Join(projectDir, ".claude.json")},
		{"launch clears the config dir", daemonDir, map[string]string{"CLAUDE_CONFIG_DIR": " "},
			filepath.Join(home, ".claude", "settings.json"), filepath.Join(home, ".claude.json")},
		{"launch home", "", map[string]string{"HOME": projectDir},
			filepath.Join(projectDir, ".claude", "settings.json"), filepath.Join(projectDir, ".claude.json")},
		{"legacy config", "", map[string]string{"CLAUDE_CONFIG_DIR": legacyDir},
			filepath.Join(legacyDir, "settings.json"), filepath.Join(legacyDir, ".config.json")},
		{"empty legacy config", "", map[string]string{"CLAUDE_CONFIG_DIR": emptyLegacyDir},
			filepath.Join(emptyLegacyDir, "settings.json"), filepath.Join(emptyLegacyDir, ".claude.json")},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("HOME", home)
			t.Setenv("CLAUDE_CONFIG_DIR", tt.daemon)
			settings, global, err := claudeLaunchConfigPaths(tt.env, "")
			if err != nil {
				t.Fatal(err)
			}
			if settings != tt.wantSettings || global != tt.wantGlobal {
				t.Fatalf("paths = %q, %q; want %q, %q", settings, global, tt.wantSettings, tt.wantGlobal)
			}
		})
	}
	t.Run("relative config dir resolves where Claude runs", func(t *testing.T) {
		t.Setenv("CLAUDE_CONFIG_DIR", "")
		workDir := t.TempDir()
		settings, global, err := claudeLaunchConfigPaths(map[string]string{"CLAUDE_CONFIG_DIR": "claude-cfg"}, workDir)
		if err != nil {
			t.Fatal(err)
		}
		dir := filepath.Join(workDir, "claude-cfg")
		if settings != filepath.Join(dir, "settings.json") || global != filepath.Join(dir, ".claude.json") {
			t.Fatalf("paths = %q, %q; want them under %q", settings, global, dir)
		}
	})
}

// With a project CLAUDE_CONFIG_DIR, PreLaunch reads that directory's settings
// and records trust and the nudge flag in its .claude.json, creating the
// directory when Claude has not used it yet. The home and daemon configs are
// left alone.
func TestPreLaunchUsesTheLaunchClaudeConfigDir(t *testing.T) {
	home := t.TempDir()
	daemonDir := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CLAUDE_CONFIG_DIR", daemonDir)
	homeSeed := `{"userID":"home"}`
	if err := os.WriteFile(filepath.Join(home, ".claude.json"), []byte(homeSeed), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(daemonDir, "settings.json"), []byte(`{"permissions":{"defaultMode":"auto"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(home, "worktree")
	readConfig := func(t *testing.T, path string) map[string]any {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var root map[string]any
		if err := json.Unmarshal(data, &root); err != nil {
			t.Fatal(err)
		}
		return root
	}

	projectDir := filepath.Join(t.TempDir(), "claude-profile")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projectDir, "settings.json"), []byte(`{"permissions":{"defaultMode":"acceptEdits"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projectDir, ".claude.json"), []byte(`{"userID":"project"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	err := (&Plugin{}).PreLaunch(context.Background(), ports.LaunchConfig{
		WorkspacePath: workspace,
		Permissions:   ports.PermissionModeDefault,
		Env:           map[string]string{"CLAUDE_CONFIG_DIR": projectDir},
	})
	if err != nil {
		t.Fatal(err)
	}
	root := readConfig(t, filepath.Join(projectDir, ".claude.json"))
	if root["hasSeenAutoDefaultNudge"] != true || root["userID"] != "project" {
		t.Fatalf("project config = %v, want the nudge flag beside the existing keys", root)
	}
	if entry, _ := root["projects"].(map[string]any)[workspace].(map[string]any); entry["hasTrustDialogAccepted"] != true {
		t.Fatalf("workspace not trusted in the project config: %v", root)
	}
	if data, err := os.ReadFile(filepath.Join(home, ".claude.json")); err != nil || string(data) != homeSeed {
		t.Fatalf("home config changed: %s, %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(daemonDir, ".claude.json")); !os.IsNotExist(err) {
		t.Fatalf("daemon config dir written: %v", err)
	}

	// A profile Claude has not used yet is created, trusted, and, since its
	// settings do not exist, left without the nudge flag.
	fresh := filepath.Join(t.TempDir(), "new-profile")
	if err := (&Plugin{}).PreLaunch(context.Background(), ports.LaunchConfig{
		WorkspacePath: workspace,
		Permissions:   ports.PermissionModeDefault,
		Env:           map[string]string{"CLAUDE_CONFIG_DIR": fresh},
	}); err != nil {
		t.Fatal(err)
	}
	root = readConfig(t, filepath.Join(fresh, ".claude.json"))
	if _, seen := root["hasSeenAutoDefaultNudge"]; seen {
		t.Fatalf("fresh profile got the nudge flag: %v", root)
	}
	if entry, _ := root["projects"].(map[string]any)[workspace].(map[string]any); entry["hasTrustDialogAccepted"] != true {
		t.Fatalf("workspace not trusted in the fresh profile: %v", root)
	}

	// Without a launch override the daemon's CLAUDE_CONFIG_DIR is used: its
	// settings already default to auto, so only trust is recorded.
	if err := (&Plugin{}).PreLaunch(context.Background(), ports.LaunchConfig{
		WorkspacePath: workspace,
		Permissions:   ports.PermissionModeDefault,
	}); err != nil {
		t.Fatal(err)
	}
	root = readConfig(t, filepath.Join(daemonDir, ".claude.json"))
	if _, seen := root["hasSeenAutoDefaultNudge"]; seen {
		t.Fatalf("daemon config got the nudge flag although settings default to auto: %v", root)
	}
	if entry, _ := root["projects"].(map[string]any)[workspace].(map[string]any); entry["hasTrustDialogAccepted"] != true {
		t.Fatalf("workspace not trusted in the daemon config: %v", root)
	}
}

func TestErrorOriginStack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocked")
	if err := os.WriteFile(path, []byte("blocked"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := SaveLocalOAuthToken(path, []byte("token"))
	var pathErr *os.PathError
	if !errors.As(err, &pathErr) {
		t.Fatalf("path error lost: %v", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/agent/claudecode")
}

func TestClaudeInChromeArgsFollowsEnabledByDefault(t *testing.T) {
	chrome := map[string]any{"chrome": nil}
	tests := []struct {
		name, config, sessionCFC, daemonCFC string
		blankSession                        bool
		want                                map[string]any
	}{
		{name: "enabled", config: `{"claudeInChromeDefaultEnabled":true}`, want: chrome},
		{name: "disabled", config: `{"claudeInChromeDefaultEnabled":false}`},
		{name: "missing config"},
		{name: "session env chooses", config: `{"claudeInChromeDefaultEnabled":true}`, sessionCFC: "0"},
		{name: "daemon env chooses", config: `{"claudeInChromeDefaultEnabled":true}`, daemonCFC: "0"},
		// A blank project value replaces the daemon's in the launched process.
		{name: "blank session value is no choice", config: `{"claudeInChromeDefaultEnabled":true}`, daemonCFC: "0", blankSession: true, want: chrome},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv(claudeInChromeEnv, tt.daemonCFC)
			dir := t.TempDir()
			if tt.config != "" {
				if err := os.WriteFile(filepath.Join(dir, ".claude.json"), []byte(tt.config), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			env := map[string]string{claudeConfigDirEnv: dir}
			if tt.sessionCFC != "" || tt.blankSession {
				env[claudeInChromeEnv] = tt.sessionCFC
			}
			if got := ClaudeInChromeArgs(env, ""); !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("ClaudeInChromeArgs = %#v, want %#v", got, tt.want)
			}
		})
	}
	t.Run("relative config dir is read in the workspace", func(t *testing.T) {
		t.Setenv(claudeInChromeEnv, "")
		workDir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(workDir, "claude-cfg"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(workDir, "claude-cfg", ".claude.json"), []byte(`{"claudeInChromeDefaultEnabled":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := ClaudeInChromeArgs(map[string]string{claudeConfigDirEnv: "claude-cfg"}, workDir); !reflect.DeepEqual(got, chrome) {
			t.Fatalf("ClaudeInChromeArgs = %#v, want %#v", got, chrome)
		}
	})
}

func TestApplyClaudeInChromeOverridesClaudeUnlessTheProjectChose(t *testing.T) {
	t.Setenv(claudeInChromeEnv, "")
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ".claude.json"), []byte(`{"claudeInChromeDefaultEnabled":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name, project string
		mode          domain.ClaudeInChromeMode
		want          bool
	}{
		{name: "follow", mode: domain.ClaudeInChromeFollow, want: true},
		{name: "off", mode: domain.ClaudeInChromeOff},
		{name: "on", mode: domain.ClaudeInChromeOn, want: true},
		{name: "project choice wins", mode: domain.ClaudeInChromeOff, project: "1", want: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			env := map[string]string{claudeConfigDirEnv: dir}
			if tt.project != "" {
				env[claudeInChromeEnv] = tt.project
			}
			New().ApplyClaudeInChrome(env, tt.mode)
			if got := ClaudeInChromeEnabled(env, ""); got != tt.want {
				t.Fatalf("enabled = %v, want %v (env %v)", got, tt.want, env)
			}
		})
	}
	t.Run("windows names match in any case", func(t *testing.T) {
		env := map[string]string{"claude_code_enable_cfc": ""}
		applyClaudeInChrome(env, domain.ClaudeInChromeOn, "windows")
		if !reflect.DeepEqual(env, map[string]string{claudeInChromeEnv: "1"}) {
			t.Fatalf("blank lowercase entry: env = %v, want only %s=1", env, claudeInChromeEnv)
		}
		env = map[string]string{"claude_code_enable_cfc": "1"}
		applyClaudeInChrome(env, domain.ClaudeInChromeOff, "windows")
		if got, _ := claudeInChromeEnvValue(env, "windows"); got != "1" || len(env) != 1 {
			t.Fatalf("project choice in lowercase: env = %v, effective %q, want it kept", env, got)
		}
		env = map[string]string{"CLAUDE_CODE_ENABLE_CFC": "0", "claude_code_enable_cfc": "1"}
		if got, _ := ClaudeInChromeEnvValue(env, "windows"); got != "1" {
			t.Fatalf("two spellings on windows: effective %q, want the last-sorting name's 1", got)
		}
		if got, set := ClaudeInChromeEnvValue(map[string]string{"claude_code_enable_cfc": "0"}, "linux"); set || got != "" {
			t.Fatalf("lowercase name on linux: effective %q set %v, want unset", got, set)
		}
	})
}

func TestClaudeInChromeArgsCacheInvalidatesOnFileEdit(t *testing.T) {
	t.Setenv(claudeInChromeEnv, "")
	dir := t.TempDir()
	path := filepath.Join(dir, ".claude.json")
	env := map[string]string{claudeConfigDirEnv: dir}
	chrome := map[string]any{"chrome": nil}

	if got := ClaudeInChromeArgs(env, ""); got != nil {
		t.Fatalf("missing file: got %#v, want nil", got)
	}
	if err := os.WriteFile(path, []byte(`{"claudeInChromeDefaultEnabled":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := ClaudeInChromeArgs(env, ""); !reflect.DeepEqual(got, chrome) {
		t.Fatalf("after create enabled: got %#v, want %#v", got, chrome)
	}
	if err := os.WriteFile(path, []byte(`{"claudeInChromeDefaultEnabled":false}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := ClaudeInChromeArgs(env, ""); got != nil {
		t.Fatalf("after edit disabled: got %#v, want nil", got)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"claudeInChromeDefaultEnabled":true }`), 0o600); err != nil {
		t.Fatal(err)
	}
	nextMod := info.ModTime().Add(2 * time.Second)
	if err := os.Chtimes(path, nextMod, nextMod); err != nil {
		t.Fatal(err)
	}
	if got := ClaudeInChromeArgs(env, ""); !reflect.DeepEqual(got, chrome) {
		t.Fatalf("after same-size mtime edit enabled: got %#v, want %#v", got, chrome)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if got := ClaudeInChromeArgs(env, ""); got != nil {
		t.Fatalf("after remove: got %#v, want nil", got)
	}
}
