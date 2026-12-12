package grok

import (
	"os"
	"path/filepath"
	"testing"
)

func writeGrokAuth(t *testing.T, contents string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("GROK_HOME", home)
	if err := os.WriteFile(filepath.Join(home, "auth.json"), []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestAccountEmail(t *testing.T) {
	t.Run("reads the email recorded beside the login", func(t *testing.T) {
		writeGrokAuth(t, `{"https://auth.x.ai::abc":{"key":"secret","email":" dev@example.com ","refresh_token":"r","first_name":"Dev"}}`)
		if got := AccountEmail(); got != "dev@example.com" {
			t.Fatalf("AccountEmail() = %q, want dev@example.com", got)
		}
	})
	t.Run("takes the x.ai issuer login over a legacy sign-in that sorts first", func(t *testing.T) {
		writeGrokAuth(t, `{"https://accounts.x.ai/sign-in":{"email":"legacy@example.com","refresh_token":"old"},"https://auth.x.ai::abc":{"email":"active@example.com","refresh_token":"r"}}`)
		if got := AccountEmail(); got != "active@example.com" {
			t.Fatalf("AccountEmail() = %q, want active@example.com", got)
		}
	})
	t.Run("never names the account from legacy or API-key entries", func(t *testing.T) {
		writeGrokAuth(t, `{"https://accounts.x.ai/sign-in":{"email":"legacy@example.com","refresh_token":"old"},"xai::api_key":{"email":"key@example.com","key":"k"}}`)
		if got := AccountEmail(); got != "" {
			t.Fatalf("AccountEmail() = %q, want empty", got)
		}
	})
	t.Run("without an issuer entry falls back to another OIDC login", func(t *testing.T) {
		writeGrokAuth(t, `{"a":{"email":"no-token@example.com"},"c":"not an object","z":{"email":"oidc@example.com","access_token":"t"}}`)
		if got := AccountEmail(); got != "oidc@example.com" {
			t.Fatalf("AccountEmail() = %q, want oidc@example.com", got)
		}
	})
	t.Run("no email, unreadable JSON and a missing file read as empty", func(t *testing.T) {
		writeGrokAuth(t, `{"a":{"key":"x"}}`)
		if got := AccountEmail(); got != "" {
			t.Fatalf("no email: AccountEmail() = %q", got)
		}
		writeGrokAuth(t, `not json`)
		if got := AccountEmail(); got != "" {
			t.Fatalf("bad JSON: AccountEmail() = %q", got)
		}
		t.Setenv("GROK_HOME", t.TempDir())
		if got := AccountEmail(); got != "" {
			t.Fatalf("missing file: AccountEmail() = %q", got)
		}
	})
}
