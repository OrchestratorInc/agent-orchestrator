package freebuff

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func pluginWithBinary(t *testing.T) *Plugin {
	t.Helper()
	p := New()
	p.resolvedBinary = "/opt/bin/freebuff"
	return p
}

func isolateConfig(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv(configDirEnv, dir)
	t.Setenv("CODEBUFF_API_KEY", "")
	return dir
}

func TestManifestIdentifiesFreebuff(t *testing.T) {
	m := New().Manifest()
	if m.ID != "freebuff" || m.Name != "Freebuff" {
		t.Fatalf("manifest = %+v", m)
	}
}

func TestLaunchCommandKeepsTaskOutOfArgv(t *testing.T) {
	isolateConfig(t)
	workspace := t.TempDir()
	cmd, err := pluginWithBinary(t).GetLaunchCommand(context.Background(), ports.LaunchConfig{
		WorkspacePath: workspace,
		Prompt:        "--not-a-flag",
		Permissions:   ports.PermissionModeBypassPermissions,
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"/opt/bin/freebuff", "--cwd", workspace}
	if strings.Join(cmd, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("cmd = %q, want %q", cmd, want)
	}
}

func TestLaunchCommandRejectsRelativeWorkspace(t *testing.T) {
	isolateConfig(t)
	if _, err := pluginWithBinary(t).GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: "relative"}); err == nil {
		t.Fatal("expected relative workspace to be rejected")
	}
}

func TestLaunchWithoutModelLeavesSettingsUntouched(t *testing.T) {
	dir := isolateConfig(t)
	if _, err := pluginWithBinary(t).GetLaunchCommand(context.Background(), ports.LaunchConfig{WorkspacePath: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "settings.json")); !os.IsNotExist(err) {
		t.Fatalf("settings.json should not be created, stat err = %v", err)
	}
}

func TestBuildAfterStartPromptSendsOnlyTheTask(t *testing.T) {
	got, err := New().BuildAfterStartPrompt(context.Background(), ports.LaunchConfig{Prompt: " Fix the bug.\n"})
	if err != nil || got != "Fix the bug." {
		t.Fatalf("prompt = %q, %v", got, err)
	}
}

// Freebuff has no private system-prompt channel, so a session carrying AO's
// standing instructions is refused at every entry point rather than sending
// them as a visible user turn, and before any native state is written.
func TestStandingInstructionsAreRefusedNotPasted(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "config")
	t.Setenv(configDirEnv, dir)
	t.Setenv("CODEBUFF_API_KEY", "")
	workspace := t.TempDir()
	file := filepath.Join(t.TempDir(), "standing.md")
	if err := os.WriteFile(file, []byte("Private.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, instructions := range map[string]ports.LaunchConfig{
		"inline": {SystemPrompt: "Private."},
		"file":   {SystemPromptFile: file},
	} {
		t.Run(name, func(t *testing.T) {
			p := pluginWithBinary(t)
			cfg := instructions
			cfg.SessionID, cfg.WorkspacePath, cfg.Prompt = "fb-1", workspace, "Fix the bug."
			refused := func(step string, err error) {
				t.Helper()
				if !errors.Is(err, ports.ErrStandingInstructionsUnsupported) {
					t.Fatalf("%s err = %v, want ErrStandingInstructionsUnsupported", step, err)
				}
			}
			_, err := p.GetPromptDeliveryStrategy(context.Background(), cfg)
			refused("delivery strategy", err)
			prompt, err := p.BuildAfterStartPrompt(context.Background(), cfg)
			refused("first turn", err)
			if strings.Contains(prompt, "Private.") {
				t.Fatalf("standing instructions reached the visible turn: %q", prompt)
			}
			release, err := p.BeginStartup(context.Background(), cfg)
			if release != nil {
				release()
			}
			refused("startup", err)
			_, err = p.GetLaunchCommand(context.Background(), cfg)
			refused("launch", err)
			_, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{
				Session:      ports.SessionRef{ID: "fb-1", WorkspacePath: workspace},
				SystemPrompt: cfg.SystemPrompt, SystemPromptFile: cfg.SystemPromptFile,
			})
			refused("restore", err)
			if ok {
				t.Fatal("restore reported a resumable command")
			}
			if _, err := os.Stat(dir); !os.IsNotExist(err) {
				t.Fatalf("refused startup touched the native config directory: %v", err)
			}
		})
	}
}

func writeChat(t *testing.T, dir, workspace, id, projectRoot string, mod time.Time) {
	t.Helper()
	chat := filepath.Join(chatsDir(dir, workspace), id)
	if err := os.MkdirAll(chat, 0o700); err != nil {
		t.Fatal(err)
	}
	state := `{"sessionState":{"fileContext":{"projectRoot":` + jsonString(projectRoot) + `}}}`
	if err := os.WriteFile(filepath.Join(chat, "run-state.json"), []byte(state), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(chat, mod, mod); err != nil {
		t.Fatal(err)
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestRestoreWithoutRecordedChatResumesOnlyAnUnambiguousChat(t *testing.T) {
	dir := isolateConfig(t)
	workspace := filepath.Join(t.TempDir(), "proj")
	other := filepath.Join(t.TempDir(), "proj")
	for _, ws := range []string{workspace, other} {
		if err := os.MkdirAll(ws, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now()
	writeChat(t, dir, workspace, "2026-10-20T10-00-00.000Z", workspace, now.Add(-time.Hour))
	// Same basename, different project: shares the chats directory but is not
	// this workspace's conversation, so it neither counts nor gets chosen.
	writeChat(t, dir, other, "2026-10-20T12-00-00.000Z", other, now)
	restore := func() ([]string, bool, error) {
		return pluginWithBinary(t).GetRestoreCommand(context.Background(), ports.RestoreConfig{
			Session: ports.SessionRef{WorkspacePath: workspace},
		})
	}
	cmd, ok, err := restore()
	if err != nil || !ok {
		t.Fatalf("restore ok=%v err=%v", ok, err)
	}
	want := []string{"/opt/bin/freebuff", "--cwd", workspace, "--continue", "2026-10-20T10-00-00.000Z"}
	if strings.Join(cmd, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("cmd = %q, want %q", cmd, want)
	}
	// A second chat makes the choice ambiguous: never guess the newest one.
	writeChat(t, dir, workspace, "2026-10-20T11-00-00.000Z", workspace, now)
	if cmd, ok, err := restore(); err != nil || ok {
		t.Fatalf("ambiguous restore cmd=%q ok=%v err=%v; want not resumable", cmd, ok, err)
	}
}

func TestRestoreRefusesMissingRecordedChat(t *testing.T) {
	dir := isolateConfig(t)
	workspace := t.TempDir()
	writeChat(t, dir, workspace, "another-chat", workspace, time.Now())
	cmd, ok, err := pluginWithBinary(t).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Session: ports.SessionRef{WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "gone"}},
	})
	if err == nil || ok || cmd != nil || !strings.Contains(err.Error(), "gone") {
		t.Fatalf("cmd=%q ok=%v err=%v; want a recovery error, not another chat", cmd, ok, err)
	}
}

func TestRestoreRefusesDotSegmentRecordedChat(t *testing.T) {
	dir := isolateConfig(t)
	workspace := t.TempDir()
	chats := chatsDir(dir, workspace)
	state := []byte(`{"sessionState":{"fileContext":{"projectRoot":` + jsonString(workspace) + `}}}`)
	// A matching run-state.json where "." and ".." would resolve must not make
	// either one a resumable chat id.
	for _, at := range []string{chats, filepath.Dir(chats)} {
		if err := os.MkdirAll(at, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(at, "run-state.json"), state, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{".", ".."} {
		cmd, ok, err := pluginWithBinary(t).GetRestoreCommand(context.Background(), ports.RestoreConfig{
			Session: ports.SessionRef{WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: id}},
		})
		if err == nil || ok || cmd != nil {
			t.Fatalf("recorded chat %q: cmd=%q ok=%v err=%v; want the recorded-chat error", id, cmd, ok, err)
		}
	}
}

func TestRestorePrefersRecordedChatID(t *testing.T) {
	dir := isolateConfig(t)
	workspace := t.TempDir()
	now := time.Now()
	writeChat(t, dir, workspace, "older", workspace, now.Add(-time.Hour))
	writeChat(t, dir, workspace, "newer", workspace, now)
	cmd, ok, err := pluginWithBinary(t).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Session: ports.SessionRef{WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "older"}},
	})
	if err != nil || !ok || cmd[len(cmd)-1] != "older" {
		t.Fatalf("cmd=%q ok=%v err=%v", cmd, ok, err)
	}
}

func TestRestoreUsesProjectConfigDirectory(t *testing.T) {
	daemonDir := isolateConfig(t)
	projectDir := t.TempDir()
	workspace := t.TempDir()
	writeChat(t, daemonDir, workspace, "daemon-chat", workspace, time.Now())
	writeChat(t, projectDir, workspace, "project-chat", workspace, time.Now())
	cmd, ok, err := pluginWithBinary(t).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Env:     map[string]string{configDirEnv: projectDir},
		Session: ports.SessionRef{WorkspacePath: workspace},
	})
	if err != nil || !ok || cmd[len(cmd)-1] != "project-chat" {
		t.Fatalf("restore cmd=%q ok=%v err=%v", cmd, ok, err)
	}
}

func TestRestoreWithoutChatFallsBackToFreshLaunch(t *testing.T) {
	isolateConfig(t)
	_, ok, err := pluginWithBinary(t).GetRestoreCommand(context.Background(), ports.RestoreConfig{
		Session: ports.SessionRef{WorkspacePath: t.TempDir()},
	})
	if err != nil || ok {
		t.Fatalf("ok=%v err=%v; want fresh-launch fallback", ok, err)
	}
}

func TestSessionInfoReportsOnlyTheRecordedChat(t *testing.T) {
	dir := isolateConfig(t)
	workspace := t.TempDir()
	writeChat(t, dir, workspace, "chat-1", workspace, time.Now())
	info, _, err := New().SessionInfo(context.Background(), ports.SessionRef{WorkspacePath: workspace})
	if err != nil || info.AgentSessionID != "" {
		t.Fatalf("info=%+v err=%v; history in the default profile must not be attributed to the session", info, err)
	}
	info, ok, err := New().SessionInfo(context.Background(), ports.SessionRef{
		WorkspacePath: workspace, Metadata: map[string]string{ports.MetadataKeyAgentSessionID: "chat-1"},
	})
	if err != nil || !ok || info.AgentSessionID != "chat-1" {
		t.Fatalf("info=%+v ok=%v err=%v", info, ok, err)
	}
}

func TestCredentialsAuthStatus(t *testing.T) {
	cases := map[string]struct {
		file string
		want ports.AgentAuthStatus
	}{
		"missing":  {"", ports.AgentAuthStatusUnauthorized},
		"token":    {`{"default":{"email":"a@b.c","authToken":"tok"}}`, ports.AgentAuthStatusConfigured},
		"keychain": {`{"default":{"email":"a@b.c","tokenStore":"keychain"}}`, ports.AgentAuthStatusConfigured},
		"empty":    {`{"default":{"email":"a@b.c"}}`, ports.AgentAuthStatusUnauthorized},
		"garbage":  {`not json`, ports.AgentAuthStatusUnauthorized},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			dir := isolateConfig(t)
			if tc.file != "" {
				if err := os.WriteFile(filepath.Join(dir, "credentials.json"), []byte(tc.file), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			got, err := localAuthStatus(context.Background(), dir)
			if err != nil || got != tc.want {
				t.Fatalf("status=%v err=%v, want %v", got, err, tc.want)
			}
		})
	}
}

func TestAPIKeyEnvironmentIsOnlyConfigured(t *testing.T) {
	dir := isolateConfig(t)
	t.Setenv("CODEBUFF_API_KEY", "key")
	if got, err := localAuthStatus(context.Background(), dir); err != nil || got != ports.AgentAuthStatusConfigured {
		t.Fatalf("status=%v err=%v", got, err)
	}
}

func TestTerminalActivity(t *testing.T) {
	p := New()
	idle := "Freebuff\n" + freebuffTerminalScreen("unlimited    ✕ End session", freebuffIdleInput)
	if state, ok := p.DetectTerminalActivity(idle); !ok || state != domain.ActivityIdle {
		t.Fatalf("idle = %v %v", state, ok)
	}
	if !p.ComposerIsEmpty(idle) {
		t.Fatal("idle composer should be empty")
	}
	active := "transcript mentions Enter a coding task\n" + freebuffTerminalScreen("working...   12s  ■ Esc", "\x1b[1m▍\x1b[0mAdd to the current task (/ for commands)")
	if state, ok := p.DetectTerminalActivity(active); !ok || state != domain.ActivityActive {
		t.Fatalf("active = %v %v", state, ok)
	}
	if _, ok := p.DetectTerminalActivity("loading\n"); ok {
		t.Fatal("unknown screen should not report a state")
	}
}
