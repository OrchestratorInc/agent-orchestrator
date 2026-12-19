package cline

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestClineProviderAuthStatusAuthorizedWithOAuth(t *testing.T) {
	writeClineProvidersFile(t, `{
		"version": 1,
		"lastUsedProvider": "cline",
		"providers": {
			"cline": {
				"settings": {
					"provider": "cline",
					"auth": {
						"accessToken": "token",
						"refreshToken": "refresh",
						"expiresAt": `+futureMillis(t)+`
					}
				}
			}
		}
	}`)

	status, ok, err := clineProviderAuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !ok || status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = (%q, %v), want (%q, true)", status, ok, ports.AgentAuthStatusAuthorized)
	}
}

func TestClineProviderAuthStatusAuthorizedWithAPIKey(t *testing.T) {
	writeClineProvidersFile(t, `{
		"version": 1,
		"lastUsedProvider": "openai",
		"providers": {
			"openai": {
				"settings": {
					"provider": "openai",
					"apiKey": "sk-test"
				}
			}
		}
	}`)

	status, ok, err := clineProviderAuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !ok || status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = (%q, %v), want (%q, true)", status, ok, ports.AgentAuthStatusAuthorized)
	}
}

func TestClineAuthStatusAuthorizedWithDocumentedEnvKey(t *testing.T) {
	t.Setenv("CLINE_API_KEY", "cline-key")
	status, err := (&Plugin{resolvedBinary: "cline"}).AuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusAuthorized)
	}
}

func TestClineProviderAuthStatusUnknownWithExpiredOAuth(t *testing.T) {
	writeClineProvidersFile(t, `{
		"version": 1,
		"lastUsedProvider": "cline",
		"providers": {
			"cline": {
				"settings": {
					"provider": "cline",
					"auth": {
						"accessToken": "token",
						"expiresAt": 1
					}
				}
			}
		}
	}`)

	status, ok, err := clineProviderAuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if ok || status != ports.AgentAuthStatusUnknown {
		t.Fatalf("status = (%q, %v), want (%q, false)", status, ok, ports.AgentAuthStatusUnknown)
	}
}

func TestClineProviderAuthStatusUnknownWhenMissing(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	for _, key := range []string{"CLINE_DIR", "CLINE_DATA_DIR", "CLINE_PROVIDER_SETTINGS_PATH"} {
		t.Setenv(key, "")
	}

	status, ok, err := clineProviderAuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if ok || status != ports.AgentAuthStatusUnknown {
		t.Fatalf("status = (%q, %v), want (%q, false)", status, ok, ports.AgentAuthStatusUnknown)
	}
}

// Readiness reads the profile the launch reads: a CLINE_DIR profile replaces
// the home profile, so a home credential cannot vouch for an empty profile.
func TestClineProviderAuthStatusFollowsClineDir(t *testing.T) {
	writeClineProvidersFile(t, `{"lastUsedProvider":"openai","providers":{"openai":{"settings":{"provider":"openai","apiKey":"sk-home"}}}}`)
	profile := t.TempDir()
	t.Setenv("CLINE_DIR", profile)

	status, ok, err := clineProviderAuthStatus(context.Background())
	if err != nil || ok || status != ports.AgentAuthStatusUnknown {
		t.Fatalf("empty CLINE_DIR profile: status = (%q, %v), error=%v, want unknown", status, ok, err)
	}

	settings := filepath.Join(profile, "data", "settings")
	if err := os.MkdirAll(settings, 0o700); err != nil {
		t.Fatal(err)
	}
	content := `{"lastUsedProvider":"moonshot","providers":{"moonshot":{"settings":{"provider":"moonshot","apiKey":"sk-profile"}}}}`
	if err := os.WriteFile(filepath.Join(settings, "providers.json"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	status, ok, err = clineProviderAuthStatus(context.Background())
	if err != nil || !ok || status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("CLINE_DIR profile: status = (%q, %v), error=%v, want authorized", status, ok, err)
	}
}

// Chat resolves a relative profile against the session workspace; readiness
// has none, so a valid file relative to the daemon must not be certified.
func TestClineProviderAuthStatusLeavesRelativeProfileInconclusive(t *testing.T) {
	writeClineProvidersFile(t, `{"lastUsedProvider":"openai","providers":{"openai":{"settings":{"provider":"openai","apiKey":"sk-home"}}}}`)
	dir := t.TempDir()
	content := `{"lastUsedProvider":"moonshot","providers":{"moonshot":{"settings":{"provider":"moonshot","apiKey":"sk-relative"}}}}`
	if err := os.WriteFile(filepath.Join(dir, "profile.json"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	for key, value := range map[string]string{"CLINE_PROVIDER_SETTINGS_PATH": "profile.json", "CLINE_DIR": "relative-profile"} {
		t.Run(key, func(t *testing.T) {
			t.Setenv(key, value)
			status, ok, err := clineProviderAuthStatus(context.Background())
			if err != nil || ok || status != ports.AgentAuthStatusUnknown {
				t.Fatalf("status = (%q, %v), error=%v, want inconclusive", status, ok, err)
			}
		})
	}
}

func writeClineProvidersFile(t *testing.T, content string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	for _, key := range []string{"CLINE_DIR", "CLINE_DATA_DIR", "CLINE_PROVIDER_SETTINGS_PATH"} {
		t.Setenv(key, "")
	}
	settingsDir := filepath.Join(home, ".cline", "data", "settings")
	if err := os.MkdirAll(settingsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(settingsDir, "providers.json"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func futureMillis(t *testing.T) string {
	t.Helper()
	return strconv.FormatInt(time.Now().Add(time.Hour).UnixMilli(), 10)
}
