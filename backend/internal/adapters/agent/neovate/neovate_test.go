package neovate

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

func TestLaunchPreservesTaskAndSeparatesInstructions(t *testing.T) {
	workspace := t.TempDir()
	for _, tc := range []struct {
		mode ports.PermissionMode
		want string
	}{
		{ports.PermissionModeDefault, "default"}, {ports.PermissionModeAcceptEdits, "autoEdit"},
		{ports.PermissionModeAuto, "autoEdit"}, {ports.PermissionModeBypassPermissions, "yolo"},
	} {
		cmd, err := (&Plugin{resolvedBinary: "neovate"}).GetLaunchCommand(context.Background(), ports.LaunchConfig{
			WorkspacePath: workspace, SessionID: "ao-session", Permissions: tc.mode,
			Prompt: "--help\n$(touch nope) 'quoted'", SystemPrompt: "hidden-standing-instructions", Config: ports.AgentConfig{Model: "local/custom"},
		})
		want := []string{"neovate", "--cwd", workspace, "--approval-mode", tc.want, "--plugin", pluginPath(workspace, "ao-session"), "--", "--help\n$(touch nope) 'quoted'"}
		if err != nil || !reflect.DeepEqual(cmd, want) {
			t.Fatalf("command = %#v, %v; want %#v", cmd, err, want)
		}
	}
}

func seedTranscript(t *testing.T, workspace, session, id string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), id+".jsonl")
	writeTestFile(t, path, `{"type":"message","role":"user","uuid":"message-1","sessionId":"`+id+`","content":"original task"}`+"\n")
	marker, _ := json.Marshal(sessionMarker{NativeID: id, Workspace: workspace, Transcript: path})
	writeTestFile(t, pluginPath(workspace, session)+".session.json", string(marker))
	return path
}

func writeTestFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestRestoreRequiresExactWorkspaceAndIntactNativeHistory(t *testing.T) {
	workspace := t.TempDir()
	path := seedTranscript(t, workspace, "ao-session", "a1b2c3d4")
	cfg := ports.RestoreConfig{Session: ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "a1b2c3d4"}}, Prompt: "follow up"}
	plugin := &Plugin{resolvedBinary: "neovate"}
	cmd, ok, err := plugin.GetRestoreCommand(context.Background(), cfg)
	if err != nil || !ok || !strings.Contains(strings.Join(cmd, " "), "--resume a1b2c3d4 -- follow up") {
		t.Fatalf("restore = %#v, %v, %v", cmd, ok, err)
	}
	for _, body := range []string{"", "{bad json", `{"type":"config","config":{}}`, `{"type":"message","role":"user","uuid":"m","sessionId":"ffffffff"}`} {
		writeTestFile(t, path, body)
		if _, ok, err := plugin.GetRestoreCommand(context.Background(), cfg); err == nil || ok {
			t.Fatalf("restore accepted invalid transcript %q", body)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := plugin.GetRestoreCommand(context.Background(), cfg); err == nil || ok {
		t.Fatal("missing transcript fell back to fresh launch")
	}
	cfg.Session.Metadata[ports.MetadataKeyAgentSessionID] = "--latest"
	if _, ok, err := plugin.GetRestoreCommand(context.Background(), cfg); err == nil || ok {
		t.Fatal("invalid native ID accepted")
	}
}

func TestRestoreRejectsWorkspaceMismatch(t *testing.T) {
	workspace := t.TempDir()
	seedTranscript(t, workspace, "ao-session", "a1b2c3d4")
	marker, _ := json.Marshal(sessionMarker{NativeID: "a1b2c3d4", Workspace: t.TempDir(), Transcript: "/unrelated"})
	writeTestFile(t, pluginPath(workspace, "ao-session")+".session.json", string(marker))
	if err := validateRestore("", workspace, "ao-session", "a1b2c3d4", ports.PermissionModeDefault); err == nil {
		t.Fatal("foreign workspace accepted")
	}
}

func TestHooksAreIdempotentAndPreserveUserConfiguration(t *testing.T) {
	workspace := t.TempDir()
	userConfig := filepath.Join(workspace, ".neovate", "config.json")
	writeTestFile(t, userConfig, `{"plugins":["my-plugin"]}`)
	cfg := ports.WorkspaceHookConfig{WorkspacePath: workspace, SessionID: "ao-session", SystemPrompt: "hidden token\n\"quotes\""}
	p := New()
	for range 2 {
		if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
			t.Fatal(err)
		}
	}
	data, err := os.ReadFile(pluginPath(workspace, cfg.SessionID))
	if err != nil || !strings.Contains(string(data), "hidden token") || strings.Contains(string(data), "__AO_CONFIG__") {
		t.Fatalf("plugin = %s, %v", data, err)
	}
	if ok, err := p.AreHooksInstalled(context.Background(), workspace); err != nil || !ok {
		t.Fatalf("hooks = %v, %v", ok, err)
	}
	if err := p.UninstallHooks(context.Background(), workspace); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(userConfig)
	if err != nil || string(data) != `{"plugins":["my-plugin"]}` {
		t.Fatalf("user config changed: %s, %v", data, err)
	}
}

func TestRefuseToOverwriteForeignPlugin(t *testing.T) {
	workspace := t.TempDir()
	writeTestFile(t, pluginPath(workspace, "session"), "// user code")
	if err := New().GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace, SessionID: "session"}); err == nil {
		t.Fatal("overwrote user plugin")
	}
}

func TestAuthPresenceIsNotAuthorization(t *testing.T) {
	for _, key := range credentialEnv {
		t.Setenv(key, "")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	p := New()
	if got, err := p.AuthStatus(context.Background()); err != nil || got != ports.AgentAuthStatusUnknown {
		t.Fatalf("empty auth = %q, %v", got, err)
	}
	writeTestFile(t, filepath.Join(home, ".neovate", "config.json"), `{"provider":{"local":{"options":{"apiKey":"configured-only"}}}}`)
	if got, err := p.AuthStatus(context.Background()); err != nil || got != ports.AgentAuthStatusConfigured {
		t.Fatalf("configured auth = %q, %v", got, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := p.AuthStatus(ctx); err == nil {
		t.Fatal("canceled auth accepted")
	}
}

// Neovate's built-in MiniMax and Z.ai providers read these keys from the
// environment, so an AO-saved key alone must report local configuration.
func TestProviderEnvironmentKeysReportConfigured(t *testing.T) {
	for _, name := range []string{"MINIMAX_API_KEY", "ZHIPU_API_KEY"} {
		t.Run(name, func(t *testing.T) {
			for _, key := range credentialEnv {
				t.Setenv(key, "")
			}
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv(name, "test-key")
			if got, err := New().AuthStatus(context.Background()); err != nil || got != ports.AgentAuthStatusConfigured {
				t.Fatalf("%s auth = %q, %v", name, got, err)
			}
		})
	}
}

func TestAuthStatusVerifiesKeysWithTheirProvider(t *testing.T) {
	for name, tc := range map[string]struct {
		env    map[string]string
		config string
		result string
		want   ports.AgentAuthStatus
		sent   []string
	}{
		"accepted":              {env: map[string]string{"OPENAI_API_KEY": "k"}, result: providerkeys.CheckValid, want: ports.AgentAuthStatusAuthorized, sent: []string{"OPENAI_API_KEY=k"}},
		"rejected":              {env: map[string]string{"OPENAI_API_KEY": "k"}, result: providerkeys.CheckInvalid, want: ports.AgentAuthStatusUnauthorized, sent: []string{"OPENAI_API_KEY=k"}},
		"rejected beside other": {env: map[string]string{"OPENAI_API_KEY": "k", "MINIMAX_API_KEY": "m"}, result: providerkeys.CheckInvalid, want: ports.AgentAuthStatusConfigured, sent: []string{"OPENAI_API_KEY=k"}},
		"unreachable":           {env: map[string]string{"OPENAI_API_KEY": "k"}, result: providerkeys.CheckUnreachable, want: ports.AgentAuthStatusConfigured, sent: []string{"OPENAI_API_KEY=k"}},
		"selected provider":     {env: map[string]string{"OPENAI_API_KEY": "k"}, config: `{"model":"anthropic/claude","provider":{"anthropic":{"options":{"apiKey":"a"}}}}`, result: providerkeys.CheckValid, want: ports.AgentAuthStatusAuthorized, sent: []string{"ANTHROPIC_API_KEY=a"}},
		"selected has no key":   {env: map[string]string{"OPENAI_API_KEY": "k"}, config: `{"model":"anthropic/claude"}`, result: providerkeys.CheckValid, want: ports.AgentAuthStatusUnknown},
		"selected unverifiable": {env: map[string]string{"OPENAI_API_KEY": "k"}, config: `{"model":"minimax/m"}`, result: providerkeys.CheckValid, want: ports.AgentAuthStatusUnknown},
		"env proxy":             {env: map[string]string{"OPENAI_API_KEY": "k", "OPENAI_API_BASE": "https://proxy.example"}, result: providerkeys.CheckValid, want: ports.AgentAuthStatusConfigured},
		"config proxy":          {config: `{"provider":{"openai":{"options":{"apiKey":"k","baseURL":"https://proxy.example"}}}}`, result: providerkeys.CheckValid, want: ports.AgentAuthStatusConfigured},
	} {
		t.Run(name, func(t *testing.T) {
			for _, provider := range verifiableProviders {
				for _, key := range provider.baseEnv {
					t.Setenv(key, "")
				}
			}
			for _, key := range credentialEnv {
				t.Setenv(key, "")
			}
			for key, value := range tc.env {
				t.Setenv(key, value)
			}
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			if tc.config != "" {
				writeTestFile(t, filepath.Join(home, ".neovate", "config.json"), tc.config)
			}
			p := New()
			var sent []string
			p.checkKey = func(_ context.Context, name, value string) (providerkeys.CheckResult, error) {
				sent = append(sent, name+"="+value)
				return providerkeys.CheckResult{Status: tc.result}, nil
			}
			got, err := p.AuthStatus(context.Background())
			if err != nil || got != tc.want || !slices.Equal(sent, tc.sent) {
				t.Fatalf("auth = %q, %v, sent %v; want %q, sent %v", got, err, sent, tc.want, tc.sent)
			}
		})
	}
}

func TestActivityDoesNotInferPermissions(t *testing.T) {
	for _, event := range []string{"permission", "tool-start", "unknown"} {
		if _, ok := DeriveActivityState(event, nil); ok {
			t.Fatalf("inferred state for %q", event)
		}
	}
	if state, ok := DeriveActivityState("user-prompt-submit", nil); !ok || state != domain.ActivityActive {
		t.Fatal("missing native submit state")
	}
	for _, event := range []string{"session-start", "stop"} {
		if state, ok := DeriveActivityState(event, nil); !ok || state != domain.ActivityIdle {
			t.Fatalf("missing native %s state", event)
		}
	}
}

func TestRejectsNativeCommandTasksAndToolRestrictions(t *testing.T) {
	p := &Plugin{resolvedBinary: "neovate"}
	for _, task := range []string{"server", "config", "!touch unintended", "/login"} {
		_, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: t.TempDir(), SessionID: "session", Prompt: task})
		if err == nil {
			t.Fatalf("accepted native command task %q", task)
		}
	}
	_, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{AllowedTools: []string{"read"}})
	if err == nil {
		t.Fatal("accepted unsupported reviewer tool restriction")
	}
}

func TestRestoreRejectsSavedApprovalsBroaderThanRequestedMode(t *testing.T) {
	for _, tc := range []struct {
		name      string
		saved     nativePermissionPolicy
		requested ports.PermissionMode
		wantError bool
	}{
		{"default", nativePermissionPolicy{ApprovalMode: "default"}, ports.PermissionModeDefault, false},
		{"saved autoEdit", nativePermissionPolicy{ApprovalMode: "autoEdit"}, ports.PermissionModeDefault, true},
		{"explicit edits", nativePermissionPolicy{ApprovalMode: "autoEdit"}, ports.PermissionModeAcceptEdits, false},
		{"saved yolo default", nativePermissionPolicy{ApprovalMode: "yolo"}, ports.PermissionModeDefault, true},
		{"saved yolo edits", nativePermissionPolicy{ApprovalMode: "yolo"}, ports.PermissionModeAcceptEdits, true},
		{"saved yolo auto", nativePermissionPolicy{ApprovalMode: "yolo"}, ports.PermissionModeAuto, true},
		{"saved tool default", nativePermissionPolicy{ApprovalTools: []string{"bash"}}, ports.PermissionModeDefault, true},
		{"saved tool edits", nativePermissionPolicy{ApprovalTools: []string{"bash"}}, ports.PermissionModeAcceptEdits, true},
		{"saved tool auto", nativePermissionPolicy{ApprovalTools: []string{"bash"}}, ports.PermissionModeAuto, true},
		{"explicit bypass", nativePermissionPolicy{ApprovalMode: "autoEdit", ApprovalTools: []string{"bash"}}, ports.PermissionModeBypassPermissions, false},
		{"saved yolo explicit bypass", nativePermissionPolicy{ApprovalMode: "yolo"}, ports.PermissionModeBypassPermissions, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			workspace := t.TempDir()
			path := seedTranscript(t, workspace, "ao-session", "a1b2c3d4")
			history, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			config, err := json.Marshal(map[string]any{"type": "config", "config": tc.saved})
			if err != nil {
				t.Fatal(err)
			}
			writeTestFile(t, path, string(config)+"\n"+string(history))
			_, ok, err := (&Plugin{resolvedBinary: "neovate"}).GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "a1b2c3d4"}}, Permissions: tc.requested})
			var refused *ports.AgentConfigRefusedError
			if errors.As(err, &refused) != tc.wantError || ok == tc.wantError {
				t.Fatalf("restore = %v, %v", ok, err)
			}
			if tc.wantError && !strings.Contains(refused.Message, "a1b2c3d4.jsonl") {
				t.Fatalf("refusal does not say how to undo it: %s", refused.Message)
			}
		})
	}
}

func TestPluginKeepsRequestLogsPrivate(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil || runtime.GOOS == "windows" {
		t.Skip("needs node and POSIX permissions")
	}
	workspace, project := t.TempDir(), filepath.Join(t.TempDir(), "project")
	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace, SessionID: "ao-session"}); err != nil {
		t.Fatal(err)
	}
	script := `const {default: plugin} = await import(process.argv[1]);
const context = {cwd: process.argv[2], argvConfig: {}, config: {model: 'ao/test'}, paths: {globalProjectDir: process.argv[3], getSessionLogPath: id => process.argv[3] + '/' + id + '.jsonl'}};
plugin.userPrompt.call(context, 'task', {sessionId: 'native'});`
	submit := func() {
		t.Helper()
		out, err := exec.Command(node, "--input-type=module", "-e", script, pluginPath(workspace, "ao-session"), workspace, project).CombinedOutput()
		if err != nil {
			t.Fatalf("userPrompt: %v\n%s", err, out)
		}
	}
	requests := filepath.Join(project, "requests")
	assertPrivate := func() {
		t.Helper()
		info, err := os.Stat(requests)
		if err != nil || info.Mode().Perm() != 0o700 {
			t.Fatalf("request log directory = %v, %v, want mode 700", info, err)
		}
	}
	submit()
	assertPrivate()
	if err := os.Chmod(requests, 0o775); err != nil {
		t.Fatal(err)
	}
	submit()
	assertPrivate()
	if err := os.Remove(requests); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(requests, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	submit()
}

func TestRestoreSurvivesARemovedWorktree(t *testing.T) {
	dataDir, workspace := t.TempDir(), filepath.Join(t.TempDir(), "worktree")
	hooks := ports.WorkspaceHookConfig{DataDir: dataDir, WorkspacePath: workspace, SessionID: "ao-session"}
	plugin := &Plugin{resolvedBinary: "neovate"}
	if err := plugin.GetAgentHooks(context.Background(), hooks); err != nil {
		t.Fatal(err)
	}
	transcript := filepath.Join(t.TempDir(), "a1b2c3d4.jsonl")
	writeTestFile(t, transcript, `{"type":"message","sessionId":"a1b2c3d4","uuid":"one","role":"user","content":"task"}`)
	marker, err := json.Marshal(sessionMarker{NativeID: "a1b2c3d4", Workspace: workspace, Transcript: transcript})
	if err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, markerPath(dataDir, workspace, "ao-session"), string(marker))
	if err := os.RemoveAll(workspace); err != nil {
		t.Fatal(err)
	}
	if err := plugin.GetAgentHooks(context.Background(), hooks); err != nil {
		t.Fatal(err)
	}
	_, ok, err := plugin.GetRestoreCommand(context.Background(), ports.RestoreConfig{DataDir: dataDir, Session: ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "a1b2c3d4"}}})
	if err != nil || !ok {
		t.Fatalf("restore after the worktree was removed = %v, %v", ok, err)
	}
	for _, wrong := range []struct{ session, workspace, nativeID string }{
		{"other-session", workspace, "a1b2c3d4"},
		{"ao-session", t.TempDir(), "a1b2c3d4"},
		{"ao-session", workspace, "ffffffff"},
	} {
		if err := validateRestore(dataDir, wrong.workspace, wrong.session, wrong.nativeID, ports.PermissionModeDefault); err == nil {
			t.Fatalf("restore accepted %+v", wrong)
		}
	}
}

func TestNeovateRunsSupervised(t *testing.T) {
	if got := New().ExitDetectionMode(); got != ports.AgentExitDetectionSupervisor {
		t.Fatalf("exit detection = %q; without it a shell keeps the terminal after Neovate exits", got)
	}
}

func TestNeovateGatesSendsOnItsFirstSignal(t *testing.T) {
	if !New().FirstSignalProvesInputReady() {
		t.Fatal("a send right after Restore would be typed before Neovate can submit it")
	}
}

func TestRestoreWithoutANativeSessionStartsFresh(t *testing.T) {
	cmd, ok, err := New().GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: ports.SessionRef{ID: "ao-session", WorkspacePath: t.TempDir()}})
	if cmd != nil || ok || err != nil {
		t.Fatalf("restore = %q, %v, %v; AO needs a plain no to relaunch the saved prompt", cmd, ok, err)
	}
}

func TestPluginKeepsInstructionsAfterClearButNotForSubagents(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil || runtime.GOOS == "windows" {
		t.Skip("needs node and a file path import")
	}
	workspace := t.TempDir()
	if err := (&Plugin{}).GetAgentHooks(context.Background(), ports.WorkspaceHookConfig{WorkspacePath: workspace, SessionID: "ao-session", SystemPrompt: "AO_RULES"}); err != nil {
		t.Fatal(err)
	}
	script := `const {default: plugin} = await import(process.argv[1]);
const context = {cwd: process.argv[2]};
for (const sessionId of ['a1b2c3d4', 'agent-e4853dd9', '00128ea3']) console.log(plugin.systemPrompt.call(context, 'base', {sessionId}).includes('AO_RULES'));`
	out, err := exec.Command(node, "--input-type=module", "-e", script, pluginPath(workspace, "ao-session"), workspace).CombinedOutput()
	if err != nil || string(out) != "true\nfalse\ntrue\n" {
		t.Fatalf("instructions for first, subagent, cleared = %q, %v", out, err)
	}
}

func TestLaunchNeedsAModelFromAOOrNeovate(t *testing.T) {
	home, workspace := t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	launch := func() error {
		_, err := (&Plugin{resolvedBinary: "neovate"}).GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: workspace, SessionID: "ao-session", Prompt: "task"})
		return err
	}
	var refused *ports.AgentConfigRefusedError
	if err := launch(); !errors.As(err, &refused) {
		t.Fatalf("launch without a model = %v", err)
	}
	for _, path := range []string{filepath.Join(home, ".neovate", "config.json"), filepath.Join(workspace, ".neovate", "config.local.json")} {
		writeTestFile(t, path, `{"model":"local/custom"}`)
		if err := launch(); err != nil {
			t.Fatalf("launch with a model in %s = %v", path, err)
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLaunchStartsNodeInsteadOfTheWindowsShim(t *testing.T) {
	dir := t.TempDir()
	node, entry := filepath.Join(dir, "node.exe"), filepath.Join(dir, "node_modules", "@neovate", "code", "dist", "cli.mjs")
	writeTestFile(t, node, "")
	writeTestFile(t, entry, "")
	shim := filepath.Join(dir, "neovate.cmd")
	writeTestFile(t, shim, "@ECHO off\r\nIF EXIST \"%dp0%/node.exe\" (\r\n  SET \"_prog=%dp0%/node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n)\r\n"+
		"endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%/node_modules/@neovate/code/dist/cli.mjs\" %*\r\n")
	cmd, err := (&Plugin{resolvedBinary: shim}).GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: dir, SessionID: "ao-session", Prompt: "one\ntwo & three", Config: ports.AgentConfig{Model: "local/custom"}})
	if err != nil || len(cmd) < 3 || cmd[0] != node || cmd[1] != entry || cmd[len(cmd)-1] != "one\ntwo & three" {
		t.Fatalf("command = %q, %v", cmd, err)
	}
}

func TestOnlyALiveApprovalPromptReadsAsBlocked(t *testing.T) {
	composer := "\n\n" + strings.Repeat("─", 40) + "\n>  \n" + strings.Repeat("─", 40) + "\n  [openai/gpt-4.1] | project-1 | 0.0K | 100%\n"
	bash := "Bash command\n  rm -rf build\n\nDo you want to proceed?\n\n> 1. Yes\n  2. Yes, and don't ask again for bash commands in\n    /tmp/x\n  3. Type here to tell neovate what to do differently\n\nEsc to exit\n"
	write := "Create file proof.txt\n hello\n\nDo you want to create proof.txt?\n\n  1. Yes\n> 2. Yes, allow all edits during this session\n  3. Type here to tell neovate what to do differently\n\nEsc to exit\n"
	busy := "Processing... (Esc to cancel, ↓ 27 tokens)"
	for name, tc := range map[string]struct {
		screen string
		want   domain.ActivityState
	}{
		"bash prompt":                {bash, domain.ActivityBlocked},
		"write prompt":               {write, domain.ActivityBlocked},
		"quoted prompt":              {bash + composer, ""},
		"other dialog":               {"Select a session\n\n> 1. Yes\n  2. No\n\nEsc to exit\n", ""},
		"running after approval":     {"bash(sleep 45)\n\n" + busy + composer, domain.ActivityActive},
		"busy text higher in a turn": {busy + "\nThat line is what Neovate prints." + composer, ""},
		"idle composer":              {"neovate\ndone" + composer, ""},
	} {
		got, ok := (&Plugin{}).DetectTerminalActivity(tc.screen)
		if got != tc.want || ok != (tc.want != "") {
			t.Errorf("%s: got %q %v, want %q", name, got, ok, tc.want)
		}
	}
}
