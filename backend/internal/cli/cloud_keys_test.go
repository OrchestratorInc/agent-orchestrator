package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestCloudKeyCommandsUseAPIKey(t *testing.T) {
	setConfigEnv(t)
	var (
		mu  sync.Mutex
		got []string
	)
	live := map[string]any{"id": "k1", "name": "ci", "level": "operate", "last4": "abcd", "createdAt": "2026-12-05T10:00:00Z", "expiresAt": nil, "lastUsedAt": nil, "revokedAt": nil}
	gone := map[string]any{"id": "k0", "name": "old", "level": "read", "last4": "wxyz", "createdAt": "2026-12-01T10:00:00Z", "expiresAt": nil, "lastUsedAt": nil, "revokedAt": "2026-12-02T10:00:00Z"}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer aok_test" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		body, _ := io.ReadAll(r.Body)
		path := strings.TrimPrefix(r.URL.Path, "/api/cloud/v1")
		mu.Lock()
		got = append(got, strings.TrimSpace(r.Method+" "+path+" "+string(body)))
		mu.Unlock()
		write := func(v any) { _ = json.NewEncoder(w).Encode(v) }
		switch {
		case path == "/me":
			write(map[string]any{"organizations": []any{map[string]any{"id": "org_1"}}})
		case r.Method == http.MethodGet && path == "/orgs/org_1/service-keys":
			write(map[string]any{"keys": []any{live, gone}})
		case r.Method == http.MethodPost && path == "/orgs/org_1/service-keys":
			var in map[string]any
			_ = json.Unmarshal(body, &in)
			write(map[string]any{"key": map[string]any{"id": "k2", "name": in["name"], "level": in["level"], "last4": "new1", "createdAt": "2026-12-05T10:00:00Z", "expiresAt": nil}, "secret": "aok_new"})
		case r.Method == http.MethodDelete && path == "/orgs/org_1/service-keys/k1":
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"code":"SERVICE_KEY_FORBIDDEN","message":"This key is read, and this route needs operate."}`)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", srv.URL)
	t.Setenv(cloudKeyEnv, "aok_test")
	run := func(args ...string) (string, error) {
		out, _, err := executeCLI(t, (&fakeClock{}).deps(), args...)
		return out, err
	}
	last := func() string {
		mu.Lock()
		defer mu.Unlock()
		return got[len(got)-1]
	}

	out, err := run("token", "create", "ci", "--host", "cloud")
	if err != nil || !strings.Contains(out, "AO_API_KEY=aok_new") {
		t.Fatalf("create = %q, %v", out, err)
	}
	if want := `POST /orgs/org_1/service-keys {"expiresInDays":30,"level":"operate","name":"ci"}`; last() != want {
		t.Fatalf("create sent %q, want %q", last(), want)
	}
	if _, err := run("token", "create", "nightly", "--host", "cloud", "--level", "read", "--expires", "never"); err != nil {
		t.Fatal(err)
	}
	if want := `POST /orgs/org_1/service-keys {"expiresInDays":null,"level":"read","name":"nightly"}`; last() != want {
		t.Fatalf("create sent %q, want %q", last(), want)
	}
	for _, args := range [][]string{
		{"token", "create", "x", "--host", "cloud", "--expires", "12h"},
		{"token", "create", "x", "--host", "cloud", "--expires", "366d"},
		{"token", "create", "x", "--host", "cloud", "--project", "p1"},
		{"token", "ls", "--host", "my-mac"},
	} {
		if _, err := run(args...); ExitCode(err) != 2 {
			t.Fatalf("%v exit = %d (%v), want 2", args, ExitCode(err), err)
		}
	}
	if out, err := run("token", "ls", "--host", "cloud"); err != nil || !strings.Contains(out, "ci") || strings.Contains(out, "old") {
		t.Fatalf("ls = %q, %v", out, err)
	}
	if out, err := run("token", "revoke", "ci", "--host", "cloud"); err != nil || out != "Revoked ci.\n" || last() != "DELETE /orgs/org_1/service-keys/k1" {
		t.Fatalf("revoke = %q, %v, sent %q", out, err, last())
	}
	if _, err := run("token", "revoke", "old", "--host", "cloud"); err == nil {
		t.Fatal("revoking an already revoked key succeeded")
	}
	if _, err := run("session", "ls", "--host", "cloud"); ExitCode(err) != exitRefused || !strings.Contains(err.Error(), "needs operate") {
		t.Fatalf("refused call exit = %d (%v), want %d", ExitCode(err), err, exitRefused)
	}
}
