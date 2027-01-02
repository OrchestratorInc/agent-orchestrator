package minimaxcodeacp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

func TestConfigureAppendsStandingInstructionsFromAFile(t *testing.T) {
	t.Setenv("MINIMAX_API_KEY", "")
	cfg := acpdriver.LaunchConfig{DataDir: t.TempDir(), SessionID: "s1", SystemPrompt: "be careful"}
	args, _, err := configure(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if len(args) != 3 || args[0] != "acp" || args[1] != "--append-system-prompt-file" {
		t.Fatalf("args = %#v", args)
	}
	data, err := os.ReadFile(args[2])
	if err != nil || string(data) != "be careful\n" && string(data) != "be careful" {
		t.Fatalf("prompt file = %q, %v", data, err)
	}
	bare, _, err := configure(context.Background(), acpdriver.LaunchConfig{})
	if err != nil || !reflect.DeepEqual(bare, []string{"acp"}) {
		t.Fatalf("no prompt: args = %#v, %v", bare, err)
	}
}

func TestConfigureGivesChatTheSavedKeyThroughAPrivateConfig(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake mcode is a shell script")
	}
	profile := t.TempDir()
	launchWith := func(version string) ([]string, error) {
		binary := filepath.Join(t.TempDir(), "mcode")
		if err := os.WriteFile(binary, []byte("#!/bin/sh\necho "+version+"\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		args, _, err := configure(t.Context(), acpdriver.LaunchConfig{
			DataDir: t.TempDir(), SessionID: "s1", ResolvedBinary: binary,
			Env: map[string]string{"MINIMAX_DATA_DIR": profile, "MINIMAX_API_KEY": "test-secret"},
		})
		return args, err
	}
	args, err := launchWith("0.9.0")
	if err != nil || len(args) != 3 || args[1] != "--config" {
		t.Fatalf("args = %#v, %v", args, err)
	}
	config, err := os.ReadFile(args[2])
	if err != nil || !strings.Contains(string(config), "${MINIMAX_API_KEY}") || strings.Contains(string(config), "test-secret") {
		t.Fatalf("config = %s, %v", config, err)
	}
	if entries, err := os.ReadDir(profile); err != nil || len(entries) != 0 {
		t.Fatalf("the user's profile was changed: %v, %v", entries, err)
	}
	var tooOld *ports.ChatAgentVersionError
	if _, err := launchWith("0.8.9"); !errors.As(err, &tooOld) || tooOld.Minimum != "0.9.0" {
		t.Fatalf("old release err = %v", err)
	}
}

type fakePlugin struct{ binary string }

func (p fakePlugin) ResolveBinary(context.Context) (string, error) { return p.binary, nil }

func (fakePlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return ports.AgentAuthStatusConfigured, nil
}

// Chat preflight runs only this check before a session and its worktree exist.
func TestValidateEnvironmentRefusesAReleaseTooOldForTheSavedKey(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fake mcode is a shell script")
	}
	for _, tc := range []struct {
		name, version, config string
		tooOld                bool
	}{
		{name: "old release", version: "0.8.7", tooOld: true},
		{name: "new release", version: "0.9.0"},
		{name: "old release with the user's own key", version: "0.8.7", config: "minimax_api:\n  apiKey: own-key\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profile, binary := t.TempDir(), filepath.Join(t.TempDir(), "mcode")
			if err := os.WriteFile(binary, []byte("#!/bin/sh\necho "+tc.version+"\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(profile, "config.yaml"), []byte(tc.config), 0o600); err != nil {
				t.Fatal(err)
			}
			err := New(fakePlugin{binary}, nil).(ports.ChatEnvironmentValidator).ValidateEnvironment(
				t.Context(), map[string]string{"MINIMAX_DATA_DIR": profile, "MINIMAX_API_KEY": "test-secret"})
			if errors.Is(err, ports.ErrChatAgentUpdateRequired) != tc.tooOld || (err != nil) != tc.tooOld {
				t.Fatalf("err = %v, want too old %v", err, tc.tooOld)
			}
		})
	}
}
