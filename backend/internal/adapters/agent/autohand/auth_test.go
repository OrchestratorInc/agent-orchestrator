package autohand

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var authNow = time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

// Autohand refuses to run until `autohand login` has stored an account token,
// so provider keys in the environment must not make it look signed in. They
// only choose the model; the CLI reports "Not signed in" and the ACP adapter
// answers session/new with "Authentication required".
func TestAutohandAuthStatusIgnoresProviderKeysWithoutSignIn(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("AUTOHAND_CONFIG", "")
	for _, name := range []string{
		"AUTOHAND_API_KEY", "AUTOHAND_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY",
		"GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY",
	} {
		t.Setenv(name, "lab-key")
	}
	status, err := (&Plugin{resolvedBinary: "autohand"}).AuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusUnauthorized {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusUnauthorized)
	}
}

func TestAutohandAuthStatusUsesAUTOHAND_CONFIG(t *testing.T) {
	t.Setenv("AUTOHAND_CONFIG", writeAutohandAuthConfig(t, `{
  "auth": {"token": "session-token", "expiresAt": "2999-01-01T00:00:00.000Z"}
}`))
	status, err := (&Plugin{resolvedBinary: "autohand"}).AuthStatus(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status = %q, want %q", status, ports.AgentAuthStatusAuthorized)
	}
}

func TestAutohandConfigAuthStatus(t *testing.T) {
	for _, tc := range []struct {
		name   string
		config string
		want   ports.AgentAuthStatus
	}{
		{"signed in", `{"auth": {"token": "session-token", "expiresAt": "2026-12-20T00:00:00.000Z", "user": {"email": "agent@example.com"}}}`, ports.AgentAuthStatusAuthorized},
		{"signed in without expiry", `{"auth": {"token": "session-token"}}`, ports.AgentAuthStatusAuthorized},
		{"expired sign-in", `{"auth": {"token": "session-token", "expiresAt": "2026-12-01T00:00:00.000Z"}}`, ports.AgentAuthStatusUnauthorized},
		{"durable credential past its expiry", `{"auth": {"token": "ahc_durable", "expiresAt": "2026-12-01T00:00:00.000Z"}}`, ports.AgentAuthStatusAuthorized},
		{"unparseable expiry", `{"auth": {"token": "session-token", "expiresAt": "soon"}}`, ports.AgentAuthStatusAuthorized},
		{"provider key only", `{"provider": "openrouter", "openrouter": {"apiKey": "real-provider-key", "model": "anthropic/claude-sonnet-5"}}`, ports.AgentAuthStatusUnauthorized},
		{"empty token", `{"auth": {"token": ""}, "provider": "zai", "zai": {"apiKey": "real-provider-key"}}`, ports.AgentAuthStatusUnauthorized},
		{"placeholder token", `{"auth": {"token": "your-token"}}`, ports.AgentAuthStatusUnauthorized},
		{"api key helper only", `{"auth": {"apiKeyHelper": "security find-generic-password -w -s autohand"}}`, ports.AgentAuthStatusUnauthorized},
		{"empty file", "  \n", ports.AgentAuthStatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := autohandConfigAuthStatus(writeAutohandAuthConfig(t, tc.config), authNow)
			if err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("status = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestAutohandConfigAuthStatusUnauthorizedWhenMissing(t *testing.T) {
	got, err := autohandConfigAuthStatus(filepath.Join(t.TempDir(), "missing.json"), authNow)
	if err != nil {
		t.Fatal(err)
	}
	if got != ports.AgentAuthStatusUnauthorized {
		t.Fatalf("status = %q, want %q", got, ports.AgentAuthStatusUnauthorized)
	}
}

func TestAutohandConfigAuthStatusReportsUnreadableConfig(t *testing.T) {
	got, err := autohandConfigAuthStatus(writeAutohandAuthConfig(t, `{"auth": `), authNow)
	if err == nil {
		t.Fatal("malformed config returned no error")
	}
	if got != ports.AgentAuthStatusUnknown {
		t.Fatalf("status = %q, want %q", got, ports.AgentAuthStatusUnknown)
	}
}

func writeAutohandAuthConfig(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}
