package minimaxcode

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestSavedKeyIsUsedOnlyWithoutACredentialOfTheUsersOwn(t *testing.T) {
	for _, tc := range []struct {
		name, config, state, key string
		want                     bool
	}{
		{name: "fresh profile", key: "test-secret", want: true},
		{name: "signed out", key: "test-secret", config: "defaultModel: minimax/MiniMax-M4\nminimaxModelSource: token_plan\nminimax_api: {}\nprovider:\n  minimax: {}\n", state: `{"status":"anonymous"}`, want: true},
		{name: "own address", key: "test-secret", config: "minimax_api:\n  baseURL: https://gateway.invalid\n", want: true},
		{name: "empty config", key: "test-secret", config: "null\n", want: true},
		{name: "no key"},
		{name: "account", key: "test-secret", state: `{"status":"authenticated"}`},
		{name: "login in flight", key: "test-secret", state: `{"status":"authorizing"}`},
		{name: "own API key", key: "test-secret", config: "minimax_api:\n  apiKey: own-key\n"},
		{name: "custom provider", key: "test-secret", config: "custom_provider:\n  local: {}\n"},
		{name: "other provider", key: "test-secret", config: "provider:\n  other: {}\n"},
		{name: "corrupt config", key: "test-secret", config: "invalid: ["},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clearAuthCredentialEnv(t)
			source, data := t.TempDir(), t.TempDir()
			t.Setenv("MINIMAX_DATA_DIR", source)
			if tc.config != "" {
				writeRefreshFixture(t, filepath.Join(source, "config.yaml"), tc.config)
			}
			if tc.state != "" {
				writeRefreshFixture(t, filepath.Join(source, "auth", "prod", "en", "mcode-public", "auth-state.json"), tc.state)
			}
			launch := func(key string) (map[string]any, string) {
				t.Helper()
				err := New().GetAgentHooks(t.Context(), ports.WorkspaceHookConfig{
					DataDir: data, SessionID: "saved-1", Env: map[string]string{"MINIMAX_DATA_DIR": source, savedKeyEnv: key},
				})
				if tc.name == "corrupt config" {
					if err == nil {
						t.Fatal("launched with a corrupt config")
					}
					return nil, ""
				}
				if err != nil {
					t.Fatal(err)
				}
				profile, _ := profilePath(data, "saved-1")
				raw, err := os.ReadFile(filepath.Join(profile, "config.yaml"))
				if err != nil {
					t.Fatal(err)
				}
				var config map[string]any
				if err := yaml.Unmarshal(raw, &config); err != nil {
					t.Fatal(err)
				}
				return config, string(raw)
			}
			config, raw := launch(tc.key)
			if got := strings.Contains(raw, "${MINIMAX_API_KEY}") && config["minimaxModelSource"] == "minimax_api_key"; got != tc.want {
				t.Fatalf("saved key used = %v, want %v:\n%s", got, tc.want, raw)
			}
			if strings.Contains(raw, "gateway.invalid") != strings.Contains(tc.config, "gateway.invalid") {
				t.Fatalf("the user's address was lost:\n%s", raw)
			}
			if strings.Contains(raw, "test-secret") {
				t.Fatalf("private config holds the key:\n%s", raw)
			}
			if tc.want {
				if _, raw := launch(""); strings.Contains(raw, "MINIMAX_API_KEY") {
					t.Fatalf("removed key is still referenced:\n%s", raw)
				}
			}
			if after, _ := os.ReadFile(filepath.Join(source, "config.yaml")); string(after) != tc.config {
				t.Fatalf("the user's config changed:\n%s", after)
			}
			if tc.want {
				t.Setenv(savedKeyEnv, tc.key)
				if status, err := (&Plugin{resolvedBinary: "mcode"}).AuthStatus(t.Context()); err != nil || status != ports.AgentAuthStatusConfigured {
					t.Fatalf("auth status = %q, %v", status, err)
				}
			}
		})
	}
}

func TestSavedKeyKeepsASignInMadeInsideTheSession(t *testing.T) {
	clearAuthCredentialEnv(t)
	source, data := t.TempDir(), t.TempDir()
	launch := func() string {
		t.Helper()
		if err := New().GetAgentHooks(t.Context(), ports.WorkspaceHookConfig{
			DataDir: data, SessionID: "saved-1", Env: map[string]string{"MINIMAX_DATA_DIR": source, savedKeyEnv: "test-secret"},
		}); err != nil {
			t.Fatal(err)
		}
		profile, _ := profilePath(data, "saved-1")
		raw, err := os.ReadFile(filepath.Join(profile, "config.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	if raw := launch(); !strings.Contains(raw, "${MINIMAX_API_KEY}") {
		t.Fatalf("saved key is not used:\n%s", raw)
	}
	profile, _ := profilePath(data, "saved-1")
	writeRefreshFixture(t, filepath.Join(profile, "auth", "prod", "en", "mcode-public", "auth-state.json"), `{"status":"authenticated"}`)
	if raw := launch(); strings.Contains(raw, "MINIMAX_API_KEY") {
		t.Fatalf("saved key overrides the session's own sign-in:\n%s", raw)
	}
}
