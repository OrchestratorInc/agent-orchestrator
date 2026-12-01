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
	t.Run("skips entries that are not logins and takes the first email in key order", func(t *testing.T) {
		writeGrokAuth(t, `{"b":{"email":"second@example.com"},"a":{"key":"x"},"c":"not an object","0":{"email":"first@example.com"}}`)
		if got := AccountEmail(); got != "first@example.com" {
			t.Fatalf("AccountEmail() = %q, want first@example.com", got)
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
