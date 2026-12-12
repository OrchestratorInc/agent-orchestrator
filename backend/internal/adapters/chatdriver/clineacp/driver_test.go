package clineacp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	acpdriver "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/acp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestConfigureStartsACPMode(t *testing.T) {
	isolateProviderSettings(t, `{"providers":{}}`)
	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	want := []string{"--acp"}
	if !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
	if env != nil {
		t.Fatalf("env = %#v, want nil", env)
	}
}

func TestConfigureEnablesAutoApproveForAutoAndBypass(t *testing.T) {
	isolateProviderSettings(t, `{"providers":{}}`)
	for _, mode := range []ports.PermissionMode{
		ports.PermissionModeAuto,
		ports.PermissionModeBypassPermissions,
	} {
		args, _, err := configure(context.Background(), acpdriver.LaunchConfig{Permissions: mode})
		if err != nil {
			t.Fatalf("configure(%q): %v", mode, err)
		}
		want := []string{"--acp", "--auto-approve", "true"}
		if !reflect.DeepEqual(args, want) {
			t.Fatalf("mode %q: args = %#v, want %#v", mode, args, want)
		}
	}
}

func TestConfigureKeepsPromptingForDefaultAndAcceptEdits(t *testing.T) {
	isolateProviderSettings(t, `{"providers":{}}`)
	for _, mode := range []ports.PermissionMode{
		ports.PermissionModeDefault,
		ports.PermissionModeAcceptEdits,
	} {
		args, _, err := configure(context.Background(), acpdriver.LaunchConfig{Permissions: mode})
		if err != nil {
			t.Fatalf("configure(%q): %v", mode, err)
		}
		want := []string{"--acp"}
		if !reflect.DeepEqual(args, want) {
			t.Fatalf("mode %q: args = %#v, want %#v", mode, args, want)
		}
	}
}

func TestConfigureDeliversModelThroughLaunchEnv(t *testing.T) {
	isolateProviderSettings(t, `{"providers":{}}`)
	args, env, err := configure(context.Background(), acpdriver.LaunchConfig{Model: "anthropic/claude-sonnet-4"})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	if want := []string{"--acp"}; !reflect.DeepEqual(args, want) {
		t.Fatalf("args = %#v, want %#v", args, want)
	}
	wantEnv := map[string]string{"CLINE_MODEL": "anthropic/claude-sonnet-4"}
	if !reflect.DeepEqual(env, wantEnv) {
		t.Fatalf("env = %#v, want %#v", env, wantEnv)
	}
}

func isolateProviderSettings(t *testing.T, content string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "providers.json")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLINE_PROVIDER_SETTINGS_PATH", path)
	t.Setenv("CLINE_PROVIDER", "")
	t.Setenv("CLINE_API_KEY", "")
	t.Setenv("CLINE_MODEL", "")
}

// Both OAuth logins can coexist; ACP must follow the saved selection rather
// than selecting the first available account and charging a different provider.
func TestConfigureUsesSavedProviderWithAOModelOverride(t *testing.T) {
	isolateProviderSettings(t, `{"lastUsedProvider":"openai-codex","providers":{"cline":{"settings":{"provider":"cline"}},"openai-codex":{"settings":{"provider":"openai-codex"}}}}`)
	_, env, err := configure(t.Context(), acpdriver.LaunchConfig{Model: " gpt-5.3-codex "})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"CLINE_PROVIDER": "openai-codex", "CLINE_MODEL": "gpt-5.3-codex"}
	if !reflect.DeepEqual(env, want) {
		t.Fatalf("launch env = %#v, want %#v", env, want)
	}
}

func TestConfigureHonorsExplicitProvider(t *testing.T) {
	isolateProviderSettings(t, `not valid JSON`)
	_, env, err := configure(t.Context(), acpdriver.LaunchConfig{Env: map[string]string{"CLINE_PROVIDER": "anthropic", "CLINE_API_KEY": "sk-user"}})
	if err != nil {
		t.Fatal(err)
	}
	if env["CLINE_PROVIDER"] != "anthropic" {
		t.Fatalf("provider = %q, want explicit anthropic", env["CLINE_PROVIDER"])
	}
}

const savedAPIKeyProvider = `{"lastUsedProvider":"moonshot","providers":{"moonshot":{"settings":{"provider":"moonshot","apiKey":"sk-saved-secret","model":"kimi-k3"}}}}`

// ACP ignores the key saved for a non-sign-in provider and would send a Cline
// sign-in token to it instead, so the launch is refused without CLINE_API_KEY.
func TestConfigureRefusesAPIKeyProviderWithoutClineAPIKey(t *testing.T) {
	isolateProviderSettings(t, savedAPIKeyProvider)
	for _, env := range []map[string]string{nil, {"CLINE_PROVIDER": "anthropic"}} {
		_, _, err := configure(t.Context(), acpdriver.LaunchConfig{Env: env})
		if !errors.Is(err, ports.ErrChatAuthRequired) {
			t.Fatalf("env %v: error = %v, want ErrChatAuthRequired", env, err)
		}
		if strings.Contains(err.Error(), "sk-saved-secret") {
			t.Fatalf("error leaks the saved key: %v", err)
		}
	}
}

// With the user's CLINE_API_KEY the launch proceeds. AO never forwards the
// saved key itself, and the saved model reaches ACP, which would otherwise
// fall back to the provider default.
func TestConfigureAPIKeyProviderUsesUserKeyAndSavedModel(t *testing.T) {
	isolateProviderSettings(t, savedAPIKeyProvider)
	for name, launch := range map[string]acpdriver.LaunchConfig{
		"launch env": {Env: map[string]string{"CLINE_API_KEY": "sk-user"}},
		"daemon env": {},
	} {
		t.Run(name, func(t *testing.T) {
			if launch.Env == nil {
				t.Setenv("CLINE_API_KEY", "sk-user")
			}
			_, env, err := configure(t.Context(), launch)
			if err != nil {
				t.Fatal(err)
			}
			want := map[string]string{"CLINE_PROVIDER": "moonshot", "CLINE_MODEL": "kimi-k3"}
			if !reflect.DeepEqual(env, want) {
				t.Fatalf("launch env = %#v, want %#v", env, want)
			}
		})
	}
}

func TestConfigureSignInProvidersNeedNoClineAPIKey(t *testing.T) {
	for _, provider := range []string{"cline", "cline-pass", "openai-codex"} {
		t.Run(provider, func(t *testing.T) {
			isolateProviderSettings(t, `{"lastUsedProvider":"`+provider+`","providers":{"`+provider+`":{"settings":{"provider":"`+provider+`"}}}}`)
			_, env, err := configure(t.Context(), acpdriver.LaunchConfig{})
			if err != nil {
				t.Fatal(err)
			}
			if env["CLINE_PROVIDER"] != provider {
				t.Fatalf("provider = %q, want %q", env["CLINE_PROVIDER"], provider)
			}
		})
	}
}

func TestConfigureModelPrecedence(t *testing.T) {
	isolateProviderSettings(t, savedAPIKeyProvider)
	t.Setenv("CLINE_API_KEY", "sk-user")
	for _, tt := range []struct {
		name    string
		launch  acpdriver.LaunchConfig
		ambient string
		want    string
	}{
		{name: "AO choice wins", launch: acpdriver.LaunchConfig{Model: "kimi-k3.1-pro"}, want: "kimi-k3.1-pro"},
		{name: "explicit launch CLINE_MODEL is kept", launch: acpdriver.LaunchConfig{Env: map[string]string{"CLINE_MODEL": "kimi-k3-fast"}}},
		{name: "explicit daemon CLINE_MODEL is kept", ambient: "kimi-k3-fast"},
		{name: "saved model otherwise", want: "kimi-k3"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv("CLINE_MODEL", tt.ambient)
			_, env, err := configure(t.Context(), tt.launch)
			if err != nil {
				t.Fatal(err)
			}
			if got := env["CLINE_MODEL"]; got != tt.want {
				t.Fatalf("CLINE_MODEL overlay = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestApprovalTransitionsCompareLaunchedAutoApprove(t *testing.T) {
	validate := acpdriver.ApprovalFixedAtLaunch("Cline ACP auto-approval", autoApprove)
	for _, tt := range []struct {
		name               string
		initial, requested ports.PermissionMode
		wantRestart        bool
	}{
		{"default to accept edits", ports.PermissionModeDefault, ports.PermissionModeAcceptEdits, false},
		{"accept edits to default", ports.PermissionModeAcceptEdits, ports.PermissionModeDefault, false},
		{"auto to bypass", ports.PermissionModeAuto, ports.PermissionModeBypassPermissions, false},
		{"bypass to auto", ports.PermissionModeBypassPermissions, ports.PermissionModeAuto, false},
		{"default to auto", ports.PermissionModeDefault, ports.PermissionModeAuto, true},
		{"bypass to accept edits", ports.PermissionModeBypassPermissions, ports.PermissionModeAcceptEdits, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			err := validate(tt.initial, ports.ChatTurnSettings{Approval: tt.requested})
			if tt.wantRestart {
				if !errors.Is(err, acpdriver.ErrACPSetterUnsupported) {
					t.Fatalf("error = %v, want restart required", err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
		})
	}
}
