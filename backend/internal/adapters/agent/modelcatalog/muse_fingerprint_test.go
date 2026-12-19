package modelcatalog

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeMuseAuth(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func museFingerprint(t *testing.T, env map[string]string) string {
	t.Helper()
	return CatalogFingerprint(context.Background(), "muse", filepath.Join(t.TempDir(), "missing-muse"), t.TempDir(), env)
}

// Muse's ACP model list is account-scoped, so the cached catalog must follow
// the stored login.
func TestCatalogFingerprintTracksTheMuseLogin(t *testing.T) {
	config := t.TempDir()
	authPath := filepath.Join(config, "muse", "auth.json")
	env := map[string]string{"XDG_CONFIG_HOME": config, "MUSE_AUTH_PATH": "", "META_API_KEY": ""}

	signedOut := museFingerprint(t, env)

	writeMuseAuth(t, authPath, `{"providers":{"meta":{"mechanism":"oauth","storage":"keychain","user_email":"a@example.com"}}}`)
	accountA := museFingerprint(t, env)
	if accountA == signedOut {
		t.Fatal("signing in did not change the Muse catalog fingerprint")
	}

	writeMuseAuth(t, authPath, `{"providers":{"meta":{"mechanism":"oauth","storage":"keychain","user_email":"b@example.com"}}}`)
	accountB := museFingerprint(t, env)
	if accountB == accountA {
		t.Fatal("switching Muse accounts did not change the catalog fingerprint")
	}

	writeMuseAuth(t, authPath, `{"providers":{"meta":{"mechanism":"api_key","api_key":"k1"}}}`)
	apiKey := museFingerprint(t, env)
	if apiKey == accountB {
		t.Fatal("switching from OAuth to an API key did not change the catalog fingerprint")
	}

	env["META_API_KEY"] = "env-key-1"
	envKey1 := museFingerprint(t, env)
	if envKey1 == apiKey {
		t.Fatal("setting META_API_KEY did not change the catalog fingerprint")
	}
	env["META_API_KEY"] = "env-key-2"
	envKey2 := museFingerprint(t, env)
	if envKey2 == envKey1 {
		t.Fatal("switching META_API_KEY to another key did not change the catalog fingerprint")
	}
	if strings.Contains(envKey2, "env-key-2") {
		t.Fatalf("fingerprint %q exposes the API key", envKey2)
	}
}

func TestCatalogFingerprintIgnoresMuseTokenRefresh(t *testing.T) {
	config := t.TempDir()
	authPath := filepath.Join(config, "muse", "auth.json")
	env := map[string]string{"XDG_CONFIG_HOME": config, "MUSE_AUTH_PATH": "", "META_API_KEY": ""}

	writeMuseAuth(t, authPath, `{"providers":{"meta":{"mechanism":"oauth","user_email":"a@example.com","access_token":"t1","refresh_token":"r1","expires_at":1}}}`)
	before := museFingerprint(t, env)
	writeMuseAuth(t, authPath, `{"providers":{"meta":{"mechanism":"oauth","user_email":"a@example.com","access_token":"t2","refresh_token":"r2","expires_at":2}}}`)
	if after := museFingerprint(t, env); after != before {
		t.Fatalf("a token refresh changed the fingerprint: %s -> %s", before, after)
	}
	if strings.Contains(before, "t1") || strings.Contains(before, "a@example.com") {
		t.Fatalf("fingerprint %q exposes login data", before)
	}
}

func TestCatalogFingerprintHonorsMuseAuthPath(t *testing.T) {
	config := t.TempDir()
	custom := filepath.Join(t.TempDir(), "custom-auth.json")
	env := map[string]string{"XDG_CONFIG_HOME": config, "MUSE_AUTH_PATH": custom, "META_API_KEY": ""}

	before := museFingerprint(t, env)
	// A login in the XDG location is not the one Muse uses when MUSE_AUTH_PATH is set.
	writeMuseAuth(t, filepath.Join(config, "muse", "auth.json"), `{"providers":{"meta":{"mechanism":"oauth","user_email":"a@example.com"}}}`)
	if museFingerprint(t, env) != before {
		t.Fatal("the XDG auth.json changed the fingerprint although MUSE_AUTH_PATH overrides it")
	}
	writeMuseAuth(t, custom, `{"providers":{"meta":{"mechanism":"oauth","user_email":"a@example.com"}}}`)
	if museFingerprint(t, env) == before {
		t.Fatal("the MUSE_AUTH_PATH login did not change the fingerprint")
	}
}
