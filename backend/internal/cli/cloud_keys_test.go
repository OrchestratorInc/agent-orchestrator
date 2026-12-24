package cli

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestCloudKeyCommands(t *testing.T) {
	f := newCloudFake(t)
	f.keys = []map[string]any{
		{"id": "k1", "name": "ci", "level": "operate", "last4": "abcd", "createdAt": "2026-12-05T10:00:00Z", "expiresAt": nil, "lastUsedAt": nil, "revokedAt": nil},
		{"id": "k0", "name": "old", "level": "read", "last4": "wxyz", "createdAt": "2026-12-01T10:00:00Z", "expiresAt": nil, "lastUsedAt": nil, "revokedAt": "2026-12-02T10:00:00Z"},
		{"id": "k5", "name": "k1", "level": "read", "last4": "efgh", "createdAt": "2026-12-01T10:00:00Z", "expiresAt": nil, "lastUsedAt": nil, "revokedAt": nil},
	}
	const keysPath = "/orgs/org_team/service-keys"
	created := func() string {
		reqs := f.find(http.MethodPost, keysPath)
		return fmt.Sprint(reqs[len(reqs)-1].body)
	}

	out, err := f.run(t, "token", "create", "ci")
	if err != nil || !strings.Contains(out, "AO_API_KEY=aok_new") || !strings.Contains(out, "`ao token revoke k2 --host cloud --org org_team`") {
		t.Fatalf("create = %q, %v", out, err)
	}
	if want := "map[expiresInDays:30 level:operate name:ci]"; created() != want {
		t.Fatalf("create sent %s, want %s", created(), want)
	}
	if _, err := f.run(t, "token", "create", "nightly", "--level", "read", "--expires", "never"); err != nil {
		t.Fatal(err)
	}
	if want := "map[expiresInDays:<nil> level:read name:nightly]"; created() != want {
		t.Fatalf("create sent %s, want %s", created(), want)
	}
	for _, args := range [][]string{
		{"token", "create", "x", "--expires", "12h"},
		{"token", "create", "x", "--expires", "366d"},
		{"token", "create", "x", "--project", "p1"},
	} {
		if _, err := f.run(t, args...); ExitCode(err) != 2 {
			t.Fatalf("%v exit = %d (%v), want 2", args, ExitCode(err), err)
		}
	}
	if _, _, err := executeCLI(t, (&fakeClock{}).deps(), "token", "ls", "--host", "my-mac"); ExitCode(err) != 2 {
		t.Fatalf("token ls --host my-mac exit = %d (%v), want 2", ExitCode(err), err)
	}
	if out, err := f.run(t, "token", "ls"); err != nil || !strings.Contains(out, "ci") || strings.Contains(out, "old") {
		t.Fatalf("ls = %q, %v", out, err)
	}
	for i, idOrName := range []string{"ci", "k1"} {
		if out, err := f.run(t, "token", "revoke", idOrName); err != nil || out != "Revoked ci.\n" || len(f.find(http.MethodDelete, keysPath+"/k1")) != i+1 {
			t.Fatalf("revoke %s = %q, %v", idOrName, out, err)
		}
	}
	if _, err := f.run(t, "token", "revoke", "old"); err == nil {
		t.Fatal("revoking an already revoked key by name succeeded")
	}
	if len(f.find(http.MethodDelete, keysPath+"/k5")) != 0 {
		t.Fatal("retrying a revoke by id revoked the key named after that id")
	}

	t.Setenv(cloudKeyEnv, "aok_test")
	if _, err := f.run(t, "session", "ls"); err != nil {
		t.Fatalf("session ls with a key: %v", err)
	}
	for _, args := range [][]string{{"token", "ls"}, {"token", "create", "x"}} {
		if _, err := f.run(t, args...); ExitCode(err) != exitRefused {
			t.Fatalf("%v with a key exit = %d (%v), want %d", args, ExitCode(err), err, exitRefused)
		}
	}
	t.Setenv(cloudKeyEnv, " ")
	if _, err := f.run(t, "session", "ls"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "set but empty") {
		t.Fatalf("blank key exit = %d (%v), want 2", ExitCode(err), err)
	}
}
