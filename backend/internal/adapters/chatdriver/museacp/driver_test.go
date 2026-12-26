package museacp

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/muse"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestConfigureLaunchArgsAndEnv(t *testing.T) {
	tests := []struct {
		name     string
		cfg      acpdriver.LaunchConfig
		wantArgs []string
	}{
		{
			name:     "default mode",
			cfg:      acpdriver.LaunchConfig{Permissions: ports.PermissionModeDefault},
			wantArgs: []string{"acp", "--trust-workspace"},
		},
		{
			name:     "auto keeps sandbox enabled",
			cfg:      acpdriver.LaunchConfig{Permissions: ports.PermissionModeAuto},
			wantArgs: []string{"acp", "--trust-workspace"},
		},
		{
			name:     "bypass disables sandbox",
			cfg:      acpdriver.LaunchConfig{Permissions: ports.PermissionModeBypassPermissions},
			wantArgs: []string{"acp", "--trust-workspace", "--disable-sandbox"},
		},
		{
			name:     "trims and forwards model",
			cfg:      acpdriver.LaunchConfig{Permissions: ports.PermissionModeAcceptEdits, Model: " muse-ember-1.1 ", SystemPrompt: " AO standing instructions "},
			wantArgs: []string{"acp", "--trust-workspace", "--model", "muse-ember-1.1"},
		},
		{
			name:     "bypass with model",
			cfg:      acpdriver.LaunchConfig{Permissions: ports.PermissionModeBypassPermissions, Model: "muse-spark-1.3"},
			wantArgs: []string{"acp", "--trust-workspace", "--disable-sandbox", "--model", "muse-spark-1.3"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			args, env, err := launch(context.Background(), tt.cfg)
			if err != nil {
				t.Fatalf("launch() error = %v", err)
			}
			if !reflect.DeepEqual(args, tt.wantArgs) {
				t.Fatalf("args = %v, want %v", args, tt.wantArgs)
			}
			if got := env[muse.DeveloperPromptEnvVar]; got != strings.TrimSpace(tt.cfg.SystemPrompt) {
				t.Fatalf("developer prompt = %q, want %q", got, tt.cfg.SystemPrompt)
			}
			if got := env[experimentalACPEnv]; got != "on" {
				t.Fatalf("env[%s] = %q, want %q", experimentalACPEnv, got, "on")
			}
		})
	}
}

func TestSessionModeMapping(t *testing.T) {
	tests := []struct {
		mode ports.PermissionMode
		want string
	}{
		{"", modeOnRequest},
		{ports.PermissionModeDefault, modeOnRequest},
		{ports.PermissionModeAcceptEdits, modeOnRequest},
		{ports.PermissionModeAuto, modeAllowAll},
		{ports.PermissionModeBypassPermissions, modeAllowAll},
	}
	for _, tt := range tests {
		if got := sessionMode(tt.mode); got != tt.want {
			t.Errorf("sessionMode(%q) = %q, want %q", tt.mode, got, tt.want)
		}
	}
}

func TestSandboxBoundaryRequiresRestart(t *testing.T) {
	validate := acpdriver.ApprovalFixedAtLaunch("Muse ACP sandbox", sandboxState)

	allowed := [][2]ports.PermissionMode{
		{ports.PermissionModeDefault, ports.PermissionModeAcceptEdits},
		{ports.PermissionModeDefault, ports.PermissionModeAuto},
		{ports.PermissionModeAcceptEdits, ports.PermissionModeAuto},
		{ports.PermissionModeAuto, ports.PermissionModeDefault},
		{ports.PermissionModeBypassPermissions, ports.PermissionModeBypassPermissions},
		{ports.PermissionModeDefault, ""},
	}
	for _, pair := range allowed {
		if err := validate(pair[0], ports.ChatTurnSettings{Approval: pair[1]}); err != nil {
			t.Errorf("validate(%q -> %q) = %v, want nil", pair[0], pair[1], err)
		}
	}

	refused := [][2]ports.PermissionMode{
		{ports.PermissionModeDefault, ports.PermissionModeBypassPermissions},
		{ports.PermissionModeAcceptEdits, ports.PermissionModeBypassPermissions},
		{ports.PermissionModeAuto, ports.PermissionModeBypassPermissions},
		{ports.PermissionModeBypassPermissions, ports.PermissionModeDefault},
		{ports.PermissionModeBypassPermissions, ports.PermissionModeAcceptEdits},
		{ports.PermissionModeBypassPermissions, ports.PermissionModeAuto},
	}
	for _, pair := range refused {
		err := validate(pair[0], ports.ChatTurnSettings{Approval: pair[1]})
		if !errors.Is(err, acpdriver.ErrACPSetterUnsupported) {
			t.Errorf("validate(%q -> %q) = %v, want ErrACPSetterUnsupported", pair[0], pair[1], err)
		}
	}
}

func TestHiddenCommands(t *testing.T) {
	for _, name := range []string{"manage-settings", "import", "migrate", "resume-claude", "resume-codex"} {
		if !hiddenCommands(acpsdk.AvailableCommand{Name: name}) {
			t.Errorf("command %q was not hidden", name)
		}
	}
	for _, name := range []string{"compact", "plan"} {
		if hiddenCommands(acpsdk.AvailableCommand{Name: name}) {
			t.Errorf("command %q should stay visible", name)
		}
	}
}

func TestVersionFloor(t *testing.T) {
	for output, ok := range map[string]bool{
		"Muse Code 1.4.25 (1.4.25-R9361.1)": true,
		"Muse Code 1.4.24":                  true,
		"Muse Code 1.4.23":                  false,
		"Muse Code 1.3.9":                   false,
		"muse":                              false,
	} {
		if err := validateVersionOutput(output); (err == nil) != ok {
			t.Errorf("validateVersionOutput(%q) = %v, want ok=%v", output, err, ok)
		}
	}
}
