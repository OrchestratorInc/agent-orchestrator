package minimaxcode

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func clearAuthCredentialEnv(t *testing.T) {
	t.Helper()
	for _, name := range authCredentialEnvNames {
		t.Setenv(name, "")
	}
}

func TestLocalAuthStatus(t *testing.T) {
	clearAuthCredentialEnv(t)
	for _, tc := range []struct {
		name, config, state, file string
		want                      ports.AgentAuthStatus
	}{
		{name: "no saved credentials", want: ports.AgentAuthStatusUnauthorized},
		{name: "logged out", config: "minimaxModelSource: token_plan\ndefaultModel: minimax/MiniMax-M2.5\n", state: `{"status":"anonymous"}`, want: ports.AgentAuthStatusUnauthorized},
		{name: "signed in", state: `{"status":"authenticated"}`, want: ports.AgentAuthStatusConfigured},
		{name: "login in flight", state: `{"status":"authorizing"}`, want: ports.AgentAuthStatusUnknown},
		{name: "corrupt state", state: "{", want: ports.AgentAuthStatusUnknown},
		{name: "API key", config: "minimax_api:\n  apiKey: fixture-key\n", want: ports.AgentAuthStatusUnknown},
		{name: "API key removed", config: "minimax_api: {}\nminimaxModelSource: token_plan\n", want: ports.AgentAuthStatusUnauthorized},
		{name: "custom provider", config: "custom_provider:\n  local: {}\n", want: ports.AgentAuthStatusUnknown},
		{name: "legacy provider", config: "provider:\n  other: {}\n", want: ports.AgentAuthStatusUnknown},
		{name: "API model source", config: "minimaxModelSource: minimax_api_key\n", want: ports.AgentAuthStatusUnknown},
		{name: "alternate model", config: "defaultModel: openai-codex/model\n", want: ports.AgentAuthStatusUnknown},
		{name: "corrupt config", config: "invalid: [", want: ports.AgentAuthStatusUnknown},
		{name: "codex credentials", file: "codex-auth.json", want: ports.AgentAuthStatusUnknown},
		{name: "runtime credentials", file: "local-runtime.auth.json", want: ports.AgentAuthStatusUnknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			write := func(name, body string) {
				t.Helper()
				path := filepath.Join(dir, name)
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.config != "" {
				write("config.yaml", tc.config)
			}
			if tc.state != "" {
				write(filepath.Join("auth", "prod", "en", "mcode-public", "auth-state.json"), tc.state)
			}
			if tc.file != "" {
				write(tc.file, "{}")
			}
			if got := localAuthStatus(dir); got != tc.want {
				t.Fatalf("auth status = %q, want %q", got, tc.want)
			}
		})
	}
	for _, name := range authCredentialEnvNames {
		t.Run(name, func(t *testing.T) {
			t.Setenv(name, "fixture-credential")
			if got := localAuthStatus(t.TempDir()); got != ports.AgentAuthStatusUnknown {
				t.Fatalf("environment credential reported %q", got)
			}
		})
	}
}

// mcode logout signs out of MAVIS_REGION's account (China by default) unless
// told otherwise, so logout carries the region the profile saved at login.
func TestLogoutArgsFollowSavedRegion(t *testing.T) {
	for _, tc := range []struct {
		name, preference string
		want             []string
	}{
		{"global", `{"version":1,"regions":{"prod":"en"},"updatedAtMs":1}`, []string{"logout", "--region", "global"}},
		{"china", `{"version":1,"regions":{"prod":"cn"},"updatedAtMs":1}`, []string{"logout", "--region", "cn"}},
		{"no preference", "", []string{"logout"}},
		{"other build only", `{"version":1,"regions":{"dev":"en"}}`, []string{"logout"}},
		{"unknown version", `{"version":2,"regions":{"prod":"en"}}`, []string{"logout"}},
		{"corrupt", `{`, []string{"logout"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profile := t.TempDir()
			t.Setenv("MINIMAX_DATA_DIR", profile)
			if tc.preference != "" {
				path := filepath.Join(profile, "preferences", "mcode-region.json")
				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(tc.preference), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if got := LogoutArgs(); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("logout args = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestLogoutArgsRemoveTheAPIKeyInUse(t *testing.T) {
	remove := []string{"provider", "remove", "minimax_api", "--yes"}
	for _, tc := range []struct {
		name, config string
		want         []string
	}{
		{"key in use", "minimaxModelSource: minimax_api_key\nminimax_api:\n  apiKey: test-key\n", remove},
		{"account in use", "minimaxModelSource: token_plan\nminimax_api:\n  apiKey: test-key\n", []string{"logout"}},
		{"no key", "minimaxModelSource: minimax_api_key\nminimax_api: {}\n", []string{"logout"}},
		{"unreadable", "minimaxModelSource: [", []string{"logout"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profile := t.TempDir()
			t.Setenv("MINIMAX_DATA_DIR", profile)
			if err := os.WriteFile(filepath.Join(profile, "config.yaml"), []byte(tc.config), 0o600); err != nil {
				t.Fatal(err)
			}
			if got := LogoutArgs(); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("logout args = %q, want %q", got, tc.want)
			}
		})
	}
}
