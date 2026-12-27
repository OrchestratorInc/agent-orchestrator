package kimchiacp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestConfigureReturnsACPMode(t *testing.T) {
	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"--mode", "acp"}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
	if env != nil {
		t.Fatalf("env = %#v, want nil", env)
	}
}

func TestConfigurePassesModel(t *testing.T) {
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{Model: "glm-5.2"})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"--mode", "acp", "--model", "glm-5.2"}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
}

func TestBackgroundTaskKeepsKimchiSettingsPrivate(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("KIMCHI_CODING_AGENT_DIR", "")
	config := filepath.Join(home, ".config", "kimchi")
	if err := os.MkdirAll(filepath.Join(config, "harness"), 0o700); err != nil {
		t.Fatal(err)
	}
	settings := filepath.Join(config, "harness", "settings.json")
	const defaults = `{"defaultProvider":"provider-a","defaultModel":"model-a"}`
	if err := os.WriteFile(settings, []byte(defaults), 0o600); err != nil {
		t.Fatal(err)
	}
	const login = `{"apiKey":"test"}`
	if err := os.WriteFile(filepath.Join(config, "config.json"), []byte(login), 0o600); err != nil {
		t.Fatal(err)
	}
	_, env, err := configure(t.Context(), acpdriver.LaunchConfig{
		WorkspacePath: t.TempDir(), Model: "provider-b/model-b", Ephemeral: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	childHome := env["HOME"]
	if childHome == "" || childHome == home || env["USERPROFILE"] != childHome {
		t.Fatalf("Kimchi did not get a private home: %q", childHome)
	}
	childConfig := filepath.Join(childHome, ".config", "kimchi")
	if got, err := os.ReadFile(filepath.Join(childConfig, "config.json")); err != nil || string(got) != login {
		t.Fatalf("helper did not inherit Kimchi login: %v", err)
	}
	dir := filepath.Join(childConfig, "harness")
	if env["KIMCHI_CODING_AGENT_DIR"] != dir || env["PI_CODING_AGENT_DIR"] != dir {
		t.Fatalf("Kimchi and Pi agent directories must both use %q", dir)
	}
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"defaultModel":"model-b"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(settings); err != nil || string(got) != defaults {
		t.Fatalf("helper changed global Kimchi settings: %s, %v", got, err)
	}
}

func TestConfigurePassesAutoPermission(t *testing.T) {
	tests := []ports.PermissionMode{
		ports.PermissionModeAcceptEdits,
		ports.PermissionModeAuto,
	}
	for _, perm := range tests {
		args, _, err := configure(context.Background(), acpdriver.LaunchConfig{Permissions: perm})
		if err != nil {
			t.Fatalf("configure(%q): %v", perm, err)
		}
		want := []string{"--mode", "acp", "--auto"}
		if !reflect.DeepEqual(args, want) {
			t.Fatalf("perm %q: args = %#v, want %#v", perm, args, want)
		}
	}
}

func TestConfigurePassesYoloPermission(t *testing.T) {
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{Permissions: ports.PermissionModeBypassPermissions})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"--mode", "acp", "--yolo"}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
}

func TestConfigurePassesModelAndPermissionTogether(t *testing.T) {
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{
		Model: "glm-5.2", Permissions: ports.PermissionModeBypassPermissions,
	})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"--mode", "acp", "--model", "glm-5.2", "--yolo"}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
}

func TestConfigureAppendsSystemPromptWhenProvided(t *testing.T) {
	data := t.TempDir()
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{DataDir: data, SessionID: "s1", SystemPrompt: "Follow AO worker rules."})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	// Kimchi reads a path given to the flag as a file, which keeps the command line short.
	file := filepath.Join(data, "prompts", "s1", "kimchi", "system-prompt.md")
	if got, err := os.ReadFile(file); err != nil || string(got) != "Follow AO worker rules." {
		t.Fatalf("system prompt file = %q, %v", got, err)
	}
	want := []string{"--mode", "acp", "--append-system-prompt", file}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
}

func TestConfigureOmitsBlankSystemPrompt(t *testing.T) {
	args, _, err := configure(context.Background(), acpdriver.LaunchConfig{SystemPrompt: "   "})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"--mode", "acp"}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
}

func TestKimchiPermissionModeMapsVocabulary(t *testing.T) {
	tests := map[ports.PermissionMode]string{
		ports.PermissionModeDefault:           "",
		ports.PermissionModeAcceptEdits:       "auto",
		ports.PermissionModeAuto:              "auto",
		ports.PermissionModeBypassPermissions: "yolo",
	}
	for permission, want := range tests {
		if got := kimchiPermissionMode(permission); got != want {
			t.Errorf("mode(%q) = %q, want %q", permission, got, want)
		}
	}
}

func TestSessionOptionsUseModelConfigOption(t *testing.T) {
	if got := sessionOptions(ports.ChatTurnSettings{}); len(got) != 0 {
		t.Fatalf("empty settings = %#v", got)
	}
	got := sessionOptions(ports.ChatTurnSettings{Model: "glm-5.2"})
	want := []acpdriver.SessionOption{{ID: "model", Value: "glm-5.2"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("options = %#v, want %#v", got, want)
	}
}

func TestSessionOptionsIncludePermissionMode(t *testing.T) {
	got := sessionOptions(ports.ChatTurnSettings{Approval: ports.PermissionModeBypassPermissions})
	want := []acpdriver.SessionOption{{ID: "permissions-mode", Value: "yolo"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("options = %#v, want %#v", got, want)
	}
}

func TestSessionOptionsIncludeModelAndPermissionMode(t *testing.T) {
	got := sessionOptions(ports.ChatTurnSettings{
		Model: "glm-5.2", Approval: ports.PermissionModeAuto,
	})
	want := []acpdriver.SessionOption{
		{ID: "model", Value: "glm-5.2"},
		{ID: "permissions-mode", Value: "auto"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("options = %#v, want %#v", got, want)
	}
}

func TestConfigureRejectsImportedRootMismatchWithoutChangingHome(t *testing.T) {
	home := t.TempDir()
	sourceRoot := filepath.Join(home, ".config", "kimchi", "harness")
	otherHome := t.TempDir()
	env := map[string]string{"HOME": otherHome, "USERPROFILE": otherHome, "KIMCHI_CODING_AGENT_DIR": sourceRoot}
	_, _, err := configure(context.Background(), acpdriver.LaunchConfig{
		ProviderConversationID: "native-import",
		Env:                    env,
	})
	if err == nil || !strings.Contains(err.Error(), "ignores KIMCHI_CODING_AGENT_DIR") {
		t.Fatalf("incompatible child root was not rejected before launch: %v", err)
	}
	if env["HOME"] != otherHome || env["USERPROFILE"] != otherHome || env["KIMCHI_CODING_AGENT_DIR"] != sourceRoot {
		t.Fatalf("root validation changed native tool/config home: %v", env)
	}
}

func TestConfigureAcceptsNativeRootAndEquivalentAlias(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".config", "kimchi", "harness")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(t.TempDir(), "native-root")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	for _, source := range []string{root, alias} {
		env := map[string]string{"HOME": home, "USERPROFILE": home, "KIMCHI_CODING_AGENT_DIR": source}
		_, overrides, err := configure(context.Background(), acpdriver.LaunchConfig{
			ProviderConversationID: "native-import",
			Env:                    env,
		})
		if err != nil || overrides != nil {
			t.Fatalf("native root rejected or home overridden: %v, %v", overrides, err)
		}
	}
}

func TestSubagentLaunchIsKimchisAgentCall(t *testing.T) {
	for _, test := range []struct {
		name  string
		input map[string]any
		want  acpdriver.AnnouncedLaunch
		ok    bool
	}{
		{"foreground by default", map[string]any{"prompt": "Read the docs", "description": " Docs ", "subagent_type": "general-purpose"},
			acpdriver.AnnouncedLaunch{ToolName: "Task", Title: "Docs", Prompt: "Read the docs", Foreground: true}, true},
		{"background with its type", map[string]any{"prompt": "Review", "description": "Review", "subagent_type": "reviewer", "run_in_background": true},
			acpdriver.AnnouncedLaunch{ToolName: "Task", Title: "Review", Prompt: "Review", AgentType: "reviewer"}, true},
		{"no agent type", map[string]any{"prompt": "Continue", "description": "Continue"}, acpdriver.AnnouncedLaunch{}, false},
		{"a shell command", map[string]any{"command": "ls"}, acpdriver.AnnouncedLaunch{}, false},
	} {
		got, ok := subagentLaunch(acpdriver.AnnouncedCall{Title: "Docs", RawInput: test.input})
		if ok != test.ok || got != test.want {
			t.Errorf("%s: launch = %+v, %v; want %+v, %v", test.name, got, ok, test.want, test.ok)
		}
	}
}

func TestFailureOriginStack(t *testing.T) {
	err := versionProbe(t.Context(), filepath.Join(t.TempDir(), "missing-kimchi"))
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("error = %v, want wrapped cause", err)
	}
	errorstest.RequireOriginStack(t, err, "adapters/chatdriver/kimchiacp")
}
