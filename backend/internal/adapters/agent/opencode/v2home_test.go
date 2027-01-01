package opencode

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestSyncV2CredentialsImportsAndSelectsActiveAccounts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	parent := t.TempDir()
	source := filepath.Join(parent, "opencode")
	if err := os.MkdirAll(source, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(source, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE credential (id TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO credential (id) VALUES ('old'), ('current'), ('other')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	isolated := filepath.Join(t.TempDir(), "opencode-v2-home")
	t.Setenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME", parent)
	logPath := filepath.Join(t.TempDir(), "calls")
	t.Setenv("AUTH_TEST_CALLS", logPath)
	binary := filepath.Join(t.TempDir(), "opencode")
	script := `#!/bin/sh
printf '%s|%s|%s|%s|%s\n' "$OPENCODE_DB" "$1" "$2" "$3" "$4" >> "$AUTH_TEST_CALLS"
case "$2" in
export)
  if [ "$OPENCODE_DB" = "` + isolated + `/opencode/opencode.db" ]; then printf '%s' "${AUTH_TEST_DESTINATION_JSON:-[]}"; exit; fi
  [ "$OPENCODE_DB" != "` + parent + `/opencode/opencode.db" ] || exit 91
  printf '%s' '[{"id":"old","integrationID":"openai","active":false,"value":"secret"},{"id":"current","integrationID":"openai","active":true,"value":"secret"},{"id":"other","integrationID":"anthropic","active":true,"value":"secret"}]'
  ;;
import)
  cat >/dev/null
  ;;
switch) [ "$3" != "$AUTH_TEST_FAIL_SWITCH" ] ;;
esac
`
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err != nil {
		t.Fatal(err)
	}
	calls, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(calls)), "\n")
	if len(lines) != 7 || !strings.HasPrefix(lines[0], filepath.Join(isolated, ".auth-source-")) {
		t.Fatalf("auth calls = %q, want export from a temporary source snapshot", calls)
	}
	database := filepath.Join(isolated, "opencode", "opencode.db")
	want := database + "|auth|export|--standalone|\n" +
		database + "|auth|import|--standalone|\n" +
		database + "|auth|import|--standalone|\n" +
		database + "|auth|switch|openai|current\n" +
		database + "|auth|import|--standalone|\n" +
		database + "|auth|switch|anthropic|other\n"
	if got := strings.Join(lines[1:], "\n") + "\n"; got != want {
		t.Fatalf("auth calls after source export = %q, want %q", got, want)
	}
	// The old source account happens to be named AO. Try the switch, and
	// exercise a provider-specific failure before the unrelated active account.
	t.Setenv("AUTH_TEST_DESTINATION_JSON", `[{"id":"old","integrationID":"openai","active":true,"label":"AO","value":"secret"}]`)
	t.Setenv("AUTH_TEST_FAIL_SWITCH", "openai")
	if err := os.Truncate(logPath, 0); err != nil {
		t.Fatal(err)
	}
	statePath := filepath.Join(isolated, ".opencode-auth-sync.json")
	if err := os.WriteFile(statePath, []byte(`{`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := SyncV2Credentials(t.Context(), binary, isolated, "", nil); err == nil {
		t.Fatal("expected the unavailable account switch to report an error")
	}
	calls, err = os.ReadFile(logPath)
	if err != nil || !strings.Contains(string(calls), "|switch|anthropic|other") {
		t.Fatalf("one unavailable account blocked the next provider: %v, %s", err, calls)
	}
	state, err := readV2SyncState(t.Context(), statePath)
	if err != nil || state.Accounts["other"].DestinationID != "other" {
		t.Fatalf("successful provider's baseline not saved: %v", err)
	}
}

func TestSyncV2CredentialsKeepsSourceAndIsolatedSelectionsSafe(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	for _, tc := range []struct {
		name        string
		destination string
		sourceValue string
		previous    string
		failImport  bool
		wantImport  bool
		wantSwitch  bool
	}{
		{"source refreshed", `[{"id":"source","integrationID":"openai","label":"Personal","active":true,"value":{"type":"oauth","refresh":"old"}}]`, "new", "old", false, true, true},
		{"failed import", `[{"id":"source","integrationID":"openai","label":"Personal","active":true,"value":{"type":"oauth","refresh":"old"}}]`, "new", "old", true, true, false},
		{"isolated refreshed", `[{"id":"source","integrationID":"openai","label":"Personal","active":true,"value":{"type":"oauth","refresh":"new"}}]`, "old", "old", false, false, false},
		{"no baseline preserves isolated", `[{"id":"source","integrationID":"openai","label":"Personal","active":true,"value":{"type":"oauth","refresh":"new"}}]`, "old", "", false, false, false},
		{"both refreshed preserves isolated", `[{"id":"source","integrationID":"openai","label":"Personal","active":true,"value":{"type":"oauth","refresh":"local"}}]`, "remote", "old", false, false, false},
		{"AO sign-in", `[{"id":"ao-key","integrationID":"openai","label":"AO","active":true,"value":{"type":"key","key":"ao-only"}}]`, "new", "", false, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parent := t.TempDir()
			source := filepath.Join(parent, "opencode")
			if err := os.MkdirAll(source, 0o700); err != nil {
				t.Fatal(err)
			}
			db, err := sql.Open("sqlite", filepath.Join(source, "opencode.db"))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(`CREATE TABLE source_only (id TEXT)`); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(`CREATE TABLE credential (id TEXT)`); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(`INSERT INTO credential (id) VALUES ('source')`); err != nil {
				t.Fatal(err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			isolated := filepath.Join(t.TempDir(), "opencode-v2-home")
			if tc.previous != "" {
				if err := os.MkdirAll(isolated, 0o700); err != nil {
					t.Fatal(err)
				}
				before := v2ValueFingerprint(json.RawMessage(`{"type":"oauth","refresh":"` + tc.previous + `"}`))
				state, err := json.Marshal(map[string]v2SyncFingerprint{"source": {Source: before, Destination: before}})
				if err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(isolated, ".opencode-auth-sync.json"), state, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME", parent)
			t.Setenv("AUTH_TEST_DESTINATION", isolated)
			t.Setenv("AUTH_TEST_DESTINATION_JSON", tc.destination)
			t.Setenv("AUTH_TEST_SOURCE_VALUE", tc.sourceValue)
			logPath := filepath.Join(t.TempDir(), "calls")
			t.Setenv("AUTH_TEST_CALLS", logPath)
			t.Setenv("AUTH_TEST_FAIL_IMPORT", fmt.Sprint(tc.failImport))
			binary := filepath.Join(t.TempDir(), "opencode")
			script := `#!/bin/sh
printf '%s|%s|%s|%s\n' "$OPENCODE_DB" "$2" "$3" "$4" >> "$AUTH_TEST_CALLS"
case "$2" in
export)
  if [ "$OPENCODE_DB" = "$AUTH_TEST_DESTINATION/opencode/opencode.db" ]; then
    printf '%s' "$AUTH_TEST_DESTINATION_JSON"
  else
    [ -f "$OPENCODE_DB" ] && [ "$OPENCODE_DB" = "$XDG_DATA_HOME/opencode/opencode.db" ] || exit 92
    [ "$XDG_DATA_HOME" != "$AO_OPENCODE_V2_AUTH_SOURCE_HOME" ] || exit 93
    printf '[{"id":"source","integrationID":"openai","label":"Personal","active":true,"value":{"type":"oauth","refresh":"%s"}}]' "$AUTH_TEST_SOURCE_VALUE"
  fi
  ;;
import)
  cat >"$AUTH_TEST_CALLS.payload"
  [ "$AUTH_TEST_FAIL_IMPORT" != true ] || exit 94
  ;;
esac
`
			if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			err = SyncV2Credentials(context.Background(), binary, isolated, "", nil)
			if tc.failImport != (err != nil) {
				t.Fatalf("sync error = %v, want import failure %t", err, tc.failImport)
			}
			calls, err := os.ReadFile(logPath)
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Contains(string(calls), "|import|"); got != tc.wantImport {
				t.Fatalf("import called = %t, want %t: %s", got, tc.wantImport, calls)
			}
			if got := strings.Contains(string(calls), "|switch|"); got != tc.wantSwitch {
				t.Fatalf("switch called = %t, want %t: %s", got, tc.wantSwitch, calls)
			}
			if tc.wantImport {
				payload, err := os.ReadFile(logPath + ".payload")
				if err != nil {
					t.Fatal(err)
				}
				var imported []v2Credential
				if err := json.Unmarshal(payload, &imported); err != nil {
					t.Fatal(err)
				}
				if len(imported) != 1 || !bytes.Contains(imported[0].Value, []byte(`"`+tc.sourceValue+`"`)) ||
					(tc.name != "AO sign-in" && imported[0].ID == "source") {
					t.Fatalf("did not import refreshed value under a new ID: %s", payload)
				}
				if tc.wantSwitch && !strings.Contains(string(calls), "|switch|openai|"+imported[0].ID+"\n") {
					t.Fatalf("switch did not target imported credential %q: %s", imported[0].ID, calls)
				}
			}
			if tc.name == "no baseline preserves isolated" {
				// The first run keeps the isolated value; a later source change
				// must still reach it when it has not refreshed independently.
				t.Setenv("AUTH_TEST_SOURCE_VALUE", "remote")
				if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err != nil {
					t.Fatal(err)
				}
				calls, err := os.ReadFile(logPath)
				if err != nil {
					t.Fatal(err)
				}
				payload, err := os.ReadFile(logPath + ".payload")
				if err != nil {
					t.Fatal(err)
				}
				var imported []v2Credential
				if err := json.Unmarshal(payload, &imported); err != nil {
					t.Fatal(err)
				}
				if len(imported) != 1 || !bytes.Contains(imported[0].Value, []byte(`"remote"`)) ||
					!strings.Contains(string(calls), "|switch|openai|"+imported[0].ID+"\n") {
					t.Fatalf("later source refresh not selected: calls %s, import %s", calls, payload)
				}
			}
			check, err := sql.Open("sqlite", filepath.Join(source, "opencode.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer check.Close()
			var table string
			if err := check.QueryRow(`SELECT name FROM sqlite_master WHERE name = 'source_only'`).Scan(&table); err != nil {
				t.Fatalf("source database changed: %v", err)
			}
			if _, err := os.Stat(filepath.Join(isolated, "opencode", "opencode.db")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("snapshot wrote into isolated store: %v", err)
			}
		})
	}
}

func TestSyncV2CredentialsExportFailureLeavesLegacySourceUntouched(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	sourceHome := t.TempDir()
	sourceStore := filepath.Join(sourceHome, "opencode")
	if err := os.Mkdir(sourceStore, 0o700); err != nil {
		t.Fatal(err)
	}
	sourceDB := filepath.Join(sourceStore, "opencode.db")
	db, err := sql.Open("sqlite", sourceDB)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE legacy (id TEXT)`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	authFile := filepath.Join(sourceStore, "auth.json")
	if err := os.WriteFile(authFile, []byte(`{"original":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	isolated := filepath.Join(t.TempDir(), "opencode-v2-home")
	t.Setenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME", sourceHome)
	binary := filepath.Join(t.TempDir(), "opencode")
	script := `#!/bin/sh
[ "$XDG_DATA_HOME" != "$AO_OPENCODE_V2_AUTH_SOURCE_HOME" ] || exit 91
printf 'migration' > "$XDG_DATA_HOME/opencode/auth.json"
exit 92
`
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err == nil {
		t.Fatal("expected source export failure")
	}
	content, err := os.ReadFile(authFile)
	if err != nil || string(content) != `{"original":true}` {
		t.Fatalf("source auth.json changed: %q, %v", content, err)
	}
	db, err = sql.Open("sqlite", sourceDB)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var table string
	if err := db.QueryRow(`SELECT name FROM sqlite_master WHERE name = 'legacy'`).Scan(&table); err != nil {
		t.Fatalf("source database changed: %v", err)
	}
	snapshots, err := filepath.Glob(filepath.Join(isolated, ".auth-source-*"))
	if err != nil || len(snapshots) != 0 {
		t.Fatalf("source snapshots left behind: %v, %v", snapshots, err)
	}
}

func TestSyncV2CredentialsLegacyMigrationUsesStableID(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	sourceHome := t.TempDir()
	store := filepath.Join(sourceHome, "opencode")
	if err := os.Mkdir(store, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(store, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE session (id TEXT)`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	authFile := filepath.Join(store, "auth.json")
	if err := os.WriteFile(authFile, []byte(`{"openai":{"type":"api","key":"legacy"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	isolated := filepath.Join(t.TempDir(), "opencode-v2-home")
	t.Setenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME", sourceHome)
	t.Setenv("AUTH_TEST_DESTINATION", isolated)
	logPath := filepath.Join(t.TempDir(), "calls")
	t.Setenv("AUTH_TEST_CALLS", logPath)
	binary := filepath.Join(t.TempDir(), "opencode")
	script := `#!/bin/sh
case "$2" in
export)
  if [ "$OPENCODE_DB" = "$AUTH_TEST_DESTINATION/opencode/opencode.db" ]; then
    if [ -f "$AUTH_TEST_CALLS.imported" ]; then cat "$AUTH_TEST_CALLS.imported"; else printf '[]'; fi
  else
    [ -f "$XDG_DATA_HOME/opencode/auth.json" ] || exit 91
    printf 'x' >>"$AUTH_TEST_CALLS.exports"
    count=$(wc -c <"$AUTH_TEST_CALLS.exports")
    printf '[{"id":"generated-%s","integrationID":"openai","label":"API key","active":true,"value":{"type":"key","key":"legacy"}}]' "$count"
  fi
  ;;
import)
  printf 'import\n' >>"$AUTH_TEST_CALLS"
  cat >"$AUTH_TEST_CALLS.imported"
  ;;
switch)
  printf 'switch\n' >>"$AUTH_TEST_CALLS"
  ;;
esac
`
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err != nil {
			t.Fatal(err)
		}
	}
	calls, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(calls) != "import\nswitch\n" {
		t.Fatalf("auth calls = %q, want one import and switch across two migrations", calls)
	}
	content, err := os.ReadFile(authFile)
	if err != nil || string(content) != `{"openai":{"type":"api","key":"legacy"}}` {
		t.Fatalf("legacy auth source changed: %q, %v", content, err)
	}
}

func TestSyncV2CredentialsSelectsExistingReplacementAfterAccountChange(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	parent := t.TempDir()
	store := filepath.Join(parent, "opencode")
	if err := os.Mkdir(store, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(store, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE credential (id TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO credential (id) VALUES ('source'), ('other')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	isolated := filepath.Join(t.TempDir(), "opencode-v2-home")
	if err := os.Mkdir(isolated, 0o700); err != nil {
		t.Fatal(err)
	}
	value := json.RawMessage(`{"type":"oauth","refresh":"new"}`)
	digest := sha256.Sum256(value)
	replacementID := uuid.NewSHA1(uuid.NameSpaceOID, append([]byte("ao-opencode-v2\x00source\x00"), digest[:]...)).String()
	previous := v2ValueFingerprint(value)
	state, err := json.Marshal(map[string]v2SyncFingerprint{"source": {Source: previous, Destination: previous}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(isolated, ".opencode-auth-sync.json"), state, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME", parent)
	t.Setenv("AUTH_TEST_DESTINATION", isolated)
	t.Setenv("AUTH_TEST_REPLACEMENT", replacementID)
	t.Setenv("AUTH_TEST_SOURCE_VALUE", "new")
	logPath := filepath.Join(t.TempDir(), "calls")
	t.Setenv("AUTH_TEST_CALLS", logPath)
	binary := filepath.Join(t.TempDir(), "opencode")
	script := `#!/bin/sh
case "$2" in
export)
  if [ "$OPENCODE_DB" = "$AUTH_TEST_DESTINATION/opencode/opencode.db" ]; then
    printf '[{"id":"source","integrationID":"openai","label":"Personal","active":false,"value":{"type":"oauth","refresh":"old"}},{"id":"%s","integrationID":"openai","label":"Personal","active":false,"value":{"type":"oauth","refresh":"new"}},{"id":"other","integrationID":"openai","label":"Personal","active":true,"value":{"type":"key","key":"other"}}]' "$AUTH_TEST_REPLACEMENT"
  else
    printf '[{"id":"source","integrationID":"openai","label":"Personal","active":true,"value":{"type":"oauth","refresh":"%s"}},{"id":"other","integrationID":"openai","label":"Personal","active":false,"value":{"type":"key","key":"other"}}]' "$AUTH_TEST_SOURCE_VALUE"
  fi
  ;;
import) cat >"$AUTH_TEST_CALLS.payload"; printf 'import\n' >>"$AUTH_TEST_CALLS" ;;
switch) printf 'switch|%s\n' "$4" >>"$AUTH_TEST_CALLS" ;;
esac
`
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err != nil {
		t.Fatal(err)
	}
	calls, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(calls); got != "switch|"+replacementID+"\n" {
		t.Fatalf("account selection = %q, want existing replacement %s without an import", got, replacementID)
	}
	// This older object-state format does not have DestinationID. A later
	// source refresh still has to import a new value, not select original r0.
	if err := os.WriteFile(filepath.Join(isolated, ".opencode-auth-sync.json"), state, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AUTH_TEST_SOURCE_VALUE", "r2")
	if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err != nil {
		t.Fatal(err)
	}
	payload, err := os.ReadFile(logPath + ".payload")
	if err != nil {
		t.Fatal(err)
	}
	var imported []v2Credential
	if err := json.Unmarshal(payload, &imported); err != nil {
		t.Fatal(err)
	}
	calls, err = os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(imported) != 1 || !bytes.Contains(imported[0].Value, []byte(`"r2"`)) ||
		!strings.HasSuffix(string(calls), "import\nswitch|"+imported[0].ID+"\n") {
		t.Fatalf("later source refresh not selected: calls %s, import %s", calls, payload)
	}
}

func TestSyncV2CredentialsPreservesRefreshedReplacement(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	parent := t.TempDir()
	store := filepath.Join(parent, "opencode")
	if err := os.Mkdir(store, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(store, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE credential (id TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO credential (id) VALUES ('source')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	isolated := filepath.Join(t.TempDir(), "opencode-v2-home")
	if err := os.Mkdir(isolated, 0o700); err != nil {
		t.Fatal(err)
	}
	sourceValue := json.RawMessage(`{"type":"oauth","refresh":"r1"}`)
	digest := sha256.Sum256(sourceValue)
	replacementID := uuid.NewSHA1(uuid.NameSpaceOID, append([]byte("ao-opencode-v2\x00source\x00"), digest[:]...)).String()
	state, err := json.Marshal(map[string]v2SyncFingerprint{"source": {
		Source: v2ValueFingerprint(sourceValue), Destination: v2ValueFingerprint(sourceValue), DestinationID: replacementID,
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(isolated, ".opencode-auth-sync.json"), state, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME", parent)
	t.Setenv("AUTH_TEST_DESTINATION", isolated)
	t.Setenv("AUTH_TEST_REPLACEMENT", replacementID)
	t.Setenv("AUTH_TEST_SELECTED", "replacement")
	t.Setenv("AUTH_TEST_REMOTE", "r1")
	logPath := filepath.Join(t.TempDir(), "calls")
	t.Setenv("AUTH_TEST_CALLS", logPath)
	binary := filepath.Join(t.TempDir(), "opencode")
	script := `#!/bin/sh
case "$2" in
export)
  if [ "$OPENCODE_DB" = "$AUTH_TEST_DESTINATION/opencode/opencode.db" ]; then
    if [ "$AUTH_TEST_SELECTED" = replacement ]; then a=true; b=false; else a=false; b=true; fi
    printf '[{"id":"source","integrationID":"openai","label":"Personal","active":false,"value":{"type":"oauth","refresh":"r0"}},{"id":"%s","integrationID":"openai","label":"Personal","active":%s,"value":{"type":"oauth","refresh":"r2"}},{"id":"other","integrationID":"openai","label":"Personal","active":%s,"value":{"type":"key","key":"other"}}]' "$AUTH_TEST_REPLACEMENT" "$a" "$b"
  else
    printf '[{"id":"source","integrationID":"openai","label":"Personal","active":true,"value":{"type":"oauth","refresh":"%s"}}]' "$AUTH_TEST_REMOTE"
  fi
  ;;
import) printf 'import\n' >>"$AUTH_TEST_CALLS" ;;
switch) printf 'switch|%s\n' "$4" >>"$AUTH_TEST_CALLS" ;;
esac
`
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(logPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("refreshed active replacement was changed: %v", err)
	}
	t.Setenv("AUTH_TEST_SELECTED", "other")
	t.Setenv("AUTH_TEST_REMOTE", "r3")
	if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err != nil {
		t.Fatal(err)
	}
	calls, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(calls); got != "switch|"+replacementID+"\n" {
		t.Fatalf("selection = %q, want refreshed replacement %s", got, replacementID)
	}
	// An earlier sync-state format had no destination ID. It must not
	// reactivate the stale original after this change is installed.
	legacyState, err := json.Marshal(map[string]string{"source": v2ValueFingerprint(sourceValue)})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(isolated, ".opencode-auth-sync.json"), legacyState, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := SyncV2Credentials(context.Background(), binary, isolated, "", nil); err != nil {
		t.Fatal(err)
	}
	calls, err = os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(calls); got != "switch|"+replacementID+"\nswitch|"+replacementID+"\n" {
		t.Fatalf("legacy state selection = %q, want refreshed replacement %s", got, replacementID)
	}
}

func TestV2NativeAuthAndSync(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	root := t.TempDir()
	home := filepath.Join(root, v2DataHomeDirName)
	t.Setenv("AO_OPENCODE_V2_AUTH_SOURCE_HOME", "")
	t.Setenv("OPENCODE_DB", filepath.Join(root, "regular #%.db"))
	db, err := sql.Open("sqlite", os.Getenv("OPENCODE_DB"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`PRAGMA journal_mode=WAL;
		CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, active INTEGER, time_created INTEGER);
		INSERT INTO credential VALUES ('source','lab','Personal','{"type":"key","key":"fixture"}',NULL,1);
		CREATE TABLE session_v2 (id TEXT, data BLOB);
		INSERT INTO session_v2 VALUES ('ses_test',zeroblob(1048576));`); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(t.TempDir(), "opencode")
	t.Setenv("AUTH_HOME", home)
	script := `#!/bin/sh
[ "$XDG_DATA_HOME" != "$AUTH_HOME" ] && [ "$OPENCODE_DB" = "$AUTH_HOME/opencode/opencode.db" ] || exit 91
cd "$AUTH_HOME" || exit 92
case "$2" in
export) [ ! -f fail-export ] || exit 93; if [ -f local ]; then cat local; else printf '[]'; fi ;;
import) [ ! -f fail-import ] || exit 94; if [ -f local ]; then cat >additional; else cat >local; fi ;;
switch) printf '%s\n' "$4" >selected ;;
esac
`
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	sync := func() error { return SyncV2Credentials(t.Context(), binary, home, "", nil) }
	local := filepath.Join(home, "local")
	switchFile := filepath.Join(home, "selected")
	if err := os.Mkdir(home, 0o700); err != nil {
		t.Fatal(err)
	}
	failImport := filepath.Join(home, "fail-import")
	if err := os.WriteFile(failImport, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := sync(); err == nil {
		t.Fatal("failed import reported success")
	}
	if err := os.Remove(failImport); err != nil {
		t.Fatal(err)
	}
	if err := sync(); err != nil {
		t.Fatal(err)
	}
	if selected, err := os.ReadFile(switchFile); err != nil || string(selected) != "source\n" {
		t.Fatalf("retry failed to select imported account: %q, %v", selected, err)
	}
	if err := WithV2NativeAuth(t.Context(), binary, home, "logout", func() error { return os.Remove(local) }); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(switchFile); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := sync(); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(local); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("signed-out account was reimported: %v", err)
		}
	}
	if err := os.Remove(filepath.Join(home, v2AuthStateFile)); err != nil {
		t.Fatal(err)
	}
	failExport := filepath.Join(home, "fail-export")
	if err := os.WriteFile(failExport, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	native := `[{"id":"mine","integrationID":"lab","active":true,"label":"Personal","value":{"type":"key","key":"native"}}]`
	if err := WithV2NativeAuth(t.Context(), binary, home, "login", func() error {
		wait, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel()
		if err := SyncV2Credentials(wait, binary, home, "", nil); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("sync overlapped interactive login: %v", err)
		}
		if err := os.Remove(failExport); err != nil {
			return err
		}
		return os.WriteFile(local, []byte(native), 0o600)
	}); err != nil {
		t.Fatal(err)
	}
	if err := sync(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(switchFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed pre-login export lost the native selection: %v", err)
	}
}

func TestV2CredentialTargetUsesAssociatedRecord(t *testing.T) {
	source := v2Credential{ID: "a", IntegrationID: "lab", Value: json.RawMessage(`{"type":"key","key":"remote"}`)}
	local := source
	local.ID, local.Value = "replacement", json.RawMessage(`{"type":"key","key":"local"}`)
	before := v2SyncFingerprint{
		Source: v2ValueFingerprint(source.Value), Destination: v2ValueFingerprint(source.Value), DestinationID: local.ID,
	}
	for _, includeOriginal := range []bool{false, true} {
		dest := map[string]v2Credential{local.ID: local}
		if includeOriginal {
			dest[source.ID] = source
		}
		got := v2CredentialTarget(source, before, dest, time.Now())
		if got.ID != local.ID || !bytes.Equal(got.Value, local.Value) {
			t.Fatalf("original present=%t: lost the associated local refresh", includeOriginal)
		}
	}

	// A source-only rotation back to a previously imported value can find
	// that the old replacement ID now holds a different local value.
	old := local
	old.ID = v2ReplacementID(source.ID, v2ValueFingerprint(source.Value))
	before.Source, before.Destination = v2ValueFingerprint(local.Value), v2ValueFingerprint(local.Value)
	dest := map[string]v2Credential{local.ID: local, old.ID: old, source.ID: {ID: source.ID, IntegrationID: "other"}}
	got := v2CredentialTarget(source, before, dest, time.Now())
	if _, occupied := dest[got.ID]; occupied || !bytes.Equal(got.Value, source.Value) {
		t.Fatal("source rotation selected an occupied ID with the wrong provider or value")
	}
}

func TestV2CredentialTargetFirstOAuthSync(t *testing.T) {
	now := time.Unix(2_000_000_000, 0)
	record := func(expiry int64, account string) v2Credential {
		return v2Credential{ID: "a", IntegrationID: "openai", Value: json.RawMessage(fmt.Sprintf(
			`{"type":"oauth","methodID":"chatgpt-browser","access":"dummy","expires":%d,"metadata":{"accountID":%q}}`, expiry, account))}
	}
	source := record(now.Add(time.Hour).UnixMilli(), "same")
	for _, tc := range []struct {
		local      v2Credential
		wantSource bool
	}{
		{record(now.Add(-time.Hour).UnixMilli(), "same"), true},
		{record(now.Add(time.Minute).UnixMilli(), "same"), false},
		{record(0, "same"), false}, // OpenCode uses zero for an unspecified lifetime.
		{record(now.Add(-time.Hour).UnixMilli(), "another"), false},
	} {
		got := v2CredentialTarget(source, v2SyncFingerprint{}, map[string]v2Credential{"a": tc.local}, now)
		if bytes.Equal(got.Value, source.Value) != tc.wantSource {
			t.Errorf("wrong first-sync choice for %s", tc.local.Value)
		}
	}
	local := record(now.Add(-time.Minute).UnixMilli(), "same")
	before := v2SyncFingerprint{Source: v2ValueFingerprint(source.Value), Destination: v2ValueFingerprint(source.Value), DestinationID: local.ID}
	if got := v2CredentialTarget(source, before, map[string]v2Credential{local.ID: local}, now); !bytes.Equal(got.Value, local.Value) {
		t.Fatal("expiry heuristic discarded an independently changed refresh credential")
	}
}

func TestPrepareV2DataHomeSnapshotsExternalDatabaseWithoutLegacyDirectory(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	source := filepath.Join(t.TempDir(), "custom.db")
	t.Setenv("OPENCODE_DB", source)
	db, err := sql.Open("sqlite", source)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`PRAGMA journal_mode=WAL; CREATE TABLE session (id TEXT); INSERT INTO session VALUES ('existing')`); err != nil {
		t.Fatal(err)
	}
	home, err := PrepareV2DataHome(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	copyDB, err := sql.Open("sqlite", ReadOnlyDSN(filepath.Join(home, "opencode", "opencode.db"), 0))
	if err != nil {
		t.Fatal(err)
	}
	defer copyDB.Close()
	var id string
	if err := copyDB.QueryRow(`SELECT id FROM session`).Scan(&id); err != nil || id != "existing" {
		t.Fatalf("external store's session not migrated: id=%q err=%v", id, err)
	}
	if _, err := os.Stat(filepath.Join(parent, "opencode")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("migration created a default source store: %v", err)
	}
}

func TestPrepareV2DataHomeSnapshotsLiveSQLiteDatabase(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	legacy := filepath.Join(parent, "opencode")
	if err := os.MkdirAll(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	databasePath := filepath.Join(legacy, "opencode.db")
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(databasePath)+"?_pragma=journal_mode(WAL)&_pragma=wal_autocheckpoint(0)&_pragma=synchronous(FULL)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO sessions (id) VALUES ('one')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO sessions (id) VALUES ('two')`); err != nil {
		t.Fatal(err)
	}
	// Keep the raw copier between the database and WAL long enough to force a
	// checkpoint after it has copied the database file but before it copies WAL.
	padding := make([]byte, 8<<20)
	if err := os.WriteFile(filepath.Join(legacy, "opencode.db-padding"), padding, 0o600); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := PrepareV2DataHome(context.Background())
		done <- err
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		staging, _ := filepath.Glob(filepath.Join(parent, v2DataHomeDirName, ".opencode-migration-*", "opencode.db-padding"))
		if len(staging) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("migration did not reach the post-database padding file")
		}
		time.Sleep(time.Millisecond)
	}
	if _, err := db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}

	migrated, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(parent, v2DataHomeDirName, "opencode", "opencode.db"))+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer migrated.Close()
	var count int
	if err := migrated.QueryRow(`SELECT COUNT(*) FROM sessions`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("migrated sessions = %d, want a consistent two-session snapshot", count)
	}
}

func TestPrepareV2DataHomeDoesNotCopyOrphanedRollbackJournal(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	legacy := filepath.Join(parent, "opencode")
	if err := os.MkdirAll(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacy, "opencode.db-journal"), []byte("orphaned journal"), 0o600); err != nil {
		t.Fatal(err)
	}

	home, err := PrepareV2DataHome(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(home, "opencode", "opencode.db-journal")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("migrated store retained rollback journal: %v", err)
	}
}

// opencode keeps downloaded language servers under bin/, whose node_modules/.bin
// is all symlinks. The migration leaves that cache behind rather than failing
// on it, or OpenCode 2 never starts for anyone who has used an LSP.
func TestPrepareV2DataHomeSkipsToolCache(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	legacy := filepath.Join(parent, "opencode")
	linkDir := filepath.Join(legacy, "bin", "node_modules", ".bin")
	if err := os.MkdirAll(linkDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../astro/bin/ls.js", filepath.Join(linkDir, "astro-ls")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(legacy, "storage"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacy, "storage", "session.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}

	home, err := PrepareV2DataHome(context.Background())
	if err != nil {
		t.Fatalf("PrepareV2DataHome: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, "opencode", "storage", "session.json")); err != nil {
		t.Fatalf("user data was not migrated: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(home, "opencode", "bin")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("tool cache was migrated (err %v), want it left behind", err)
	}
}

// OpenCode keeps the git worktrees it creates inside the data store, so they
// hold ordinary project symlinks such as node_modules/.bin entries. Those must
// not fail the migration, and the original worktree must stay usable.
func TestPrepareV2DataHomeSkipsWorktrees(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	t.Setenv("OPENCODE_DB", "")
	legacy := filepath.Join(parent, "opencode")
	modules := filepath.Join(legacy, "worktree", "537498", "project", "web", "node_modules")
	for _, dir := range []string{filepath.Join(modules, ".bin"), filepath.Join(modules, "acorn", "bin"), filepath.Join(legacy, "storage", "worktree")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range []string{filepath.Join(modules, "acorn", "bin", "acorn"), filepath.Join(legacy, "storage", "worktree", "session.json")} {
		if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	link := filepath.Join(modules, ".bin", "acorn")
	if err := os.Symlink(filepath.Join("..", "acorn", "bin", "acorn"), link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	home, err := PrepareV2DataHome(context.Background())
	if err != nil {
		t.Fatalf("PrepareV2DataHome: %v", err)
	}
	// Only the top-level directory is OpenCode's worktree store.
	if _, err := os.Stat(filepath.Join(home, "opencode", "storage", "worktree", "session.json")); err != nil {
		t.Fatalf("user data was not migrated: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(home, "opencode", "worktree")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worktrees were migrated (err %v), want them left behind", err)
	}
	if _, err := os.Stat(link); err != nil {
		t.Fatalf("legacy worktree changed: %v", err)
	}
}

func TestPrepareV2DataHomeStopsWaitingForMigrationLockOnCancel(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	legacy := filepath.Join(parent, "opencode")
	if err := os.MkdirAll(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(legacy, "opencode.db")))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`BEGIN EXCLUSIVE`); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = db.Exec(`ROLLBACK`) }()

	firstDone := make(chan error, 1)
	go func() {
		_, err := PrepareV2DataHome(context.Background())
		firstDone <- err
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		staging, _ := filepath.Glob(filepath.Join(parent, v2DataHomeDirName, ".opencode-migration-*"))
		if len(staging) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("first migration did not acquire the migration lock")
		}
		time.Sleep(time.Millisecond)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := PrepareV2DataHome(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("second migration error = %v, want deadline while waiting for lock", err)
	}
	if _, err := db.Exec(`ROLLBACK`); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-firstDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("first migration did not finish after releasing SQLite lock")
	}
}

func TestPrepareV2DataHomeExplainsAbortedMigration(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	legacy := filepath.Join(parent, "opencode")
	if err := os.MkdirAll(legacy, 0o700); err != nil {
		t.Fatal(err)
	}
	credentialPath := filepath.Join(legacy, "auth.json")
	if err := os.WriteFile(credentialPath, []byte(`{"anthropic":{"type":"api"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(legacy, "opencode.db")))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`BEGIN EXCLUSIVE`); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = db.Exec(`ROLLBACK`) }()

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := PrepareV2DataHome(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("migration error = %v, want deadline", err)
	} else if !strings.Contains(err.Error(), "left unchanged") || !strings.Contains(err.Error(), legacy) {
		t.Fatalf("migration error = %v, want actionable legacy-store guidance", err)
	}
	if _, err := os.Stat(credentialPath); err != nil {
		t.Fatalf("aborted migration changed the legacy store: %v", err)
	}
	if _, err := os.Stat(filepath.Join(parent, v2DataHomeDirName, "opencode")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("aborted migration activated an isolated store: %v", err)
	}
}

func TestSnapshotSQLiteDatabaseReportsProlongedLock(t *testing.T) {
	previous := v2LegacyDatabaseBusyTimeout
	v2LegacyDatabaseBusyTimeout = 30 * time.Millisecond
	t.Cleanup(func() { v2LegacyDatabaseBusyTimeout = previous })

	source := filepath.Join(t.TempDir(), "opencode.db")
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(source))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`BEGIN EXCLUSIVE`); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = db.Exec(`ROLLBACK`) }()

	started := time.Now()
	err = snapshotSQLiteDatabase(context.Background(), source, filepath.Join(t.TempDir(), "snapshot.db"))
	if err == nil || !strings.Contains(err.Error(), "quit OpenCode 1") {
		t.Fatalf("snapshot error = %v, want actionable lock guidance", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("snapshot retried a locked database for %s", elapsed)
	}
}

// removeAtCheckContext runs remove on the Nth ctx.Err() call. copyTree checks its
// context at every walked entry and copied chunk, so raising N moves the deletion
// across each point of the copy without relying on timing.
type removeAtCheckContext struct {
	context.Context
	at     int
	calls  int
	remove func()
}

func (c *removeAtCheckContext) Err() error {
	c.calls++
	if c.calls == c.at {
		c.remove()
	}
	return c.Context.Err()
}

// A live OpenCode prunes its shell output while the migration copies the store.
func TestCopyTreeToleratesEntriesVanishingAtAnyPoint(t *testing.T) {
	const project = "9b29c8a3ea477dcfbde51766b401cd337ce370e8"
	tests := []struct {
		name         string
		remove       func(source string)
		wantVanished string
	}{
		{
			name: "file",
			remove: func(source string) {
				_ = os.Remove(filepath.Join(source, "shell", project, "sh_1.out"))
			},
			wantVanished: filepath.Join("shell", project, "sh_1.out"),
		},
		{
			name: "directory",
			remove: func(source string) {
				_ = os.RemoveAll(filepath.Join(source, "shell", project))
			},
			wantVanished: filepath.Join("shell", project),
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			for at := 1; ; at++ {
				source, destination := t.TempDir(), t.TempDir()
				for _, entry := range []string{
					filepath.Join("shell", project, "sh_0.out"),
					filepath.Join("shell", project, "sh_1.out"),
					filepath.Join("storage", "session.json"),
				} {
					if err := os.MkdirAll(filepath.Join(source, filepath.Dir(entry)), 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(source, entry), []byte("data"), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				ctx := &removeAtCheckContext{
					Context: context.Background(),
					at:      at,
					remove:  func() { tt.remove(source) },
				}
				if err := copyTree(ctx, source, destination); err != nil {
					t.Fatalf("deleting at context check %d: copyTree: %v", at, err)
				}
				if _, err := os.Stat(filepath.Join(destination, "storage", "session.json")); err != nil {
					t.Fatalf("deleting at context check %d: lost unrelated data: %v", at, err)
				}
				if at > ctx.calls {
					// Every check has been exercised; this run deleted nothing,
					// so it must have copied the entry under test.
					if _, err := os.Stat(filepath.Join(destination, tt.wantVanished)); err != nil {
						t.Fatalf("copy without a deletion lost %s: %v", tt.wantVanished, err)
					}
					return
				}
			}
		})
	}
}

func TestPrepareV2DataHomeFinishesWhenLegacyEntryVanishes(t *testing.T) {
	parent := t.TempDir()
	t.Setenv("XDG_DATA_HOME", parent)
	legacy := filepath.Join(parent, "opencode")
	shell := filepath.Join(legacy, "shell", "project")
	if err := os.MkdirAll(shell, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"sh_0.out", "sh_1.out"} {
		if err := os.WriteFile(filepath.Join(shell, name), []byte("data"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Checks run in a fixed order: PrepareV2DataHome, the root, shell,
	// shell/project, sh_0.out and its two chunk reads. Check 7 is therefore the
	// last one before the walk reaches sh_1.out, which it has already listed.
	ctx := &removeAtCheckContext{
		Context: context.Background(),
		at:      7,
		remove:  func() { _ = os.Remove(filepath.Join(shell, "sh_1.out")) },
	}
	var logs bytes.Buffer
	previousLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previousLogger) })
	home, err := PrepareV2DataHome(ctx)
	if err != nil {
		t.Fatalf("PrepareV2DataHome: %v", err)
	}
	// Only the skip logs this. A deletion before the listing would pass unnoticed.
	if !strings.Contains(logs.String(), "sh_1.out") {
		t.Fatalf("the deletion at check %d did not hit the vanished-entry skip; logs: %s", ctx.at, logs.String())
	}
	if _, err := os.Stat(filepath.Join(home, "opencode", "shell", "project", "sh_0.out")); err != nil {
		t.Fatalf("surviving entry was not migrated: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, "opencode", "shell", "project", "sh_1.out")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("vanished entry state: %v", err)
	}
}

// Children of a deleted store are skipped as vanished, so only the root check
// stops a near-empty copy from becoming the permanent store.
func TestPrepareV2DataHomeFailsWhenWholeLegacyStoreVanishes(t *testing.T) {
	for at := 1; ; at++ {
		parent := t.TempDir()
		t.Setenv("XDG_DATA_HOME", parent)
		legacy := filepath.Join(parent, "opencode")
		for _, entry := range []string{
			filepath.Join("shell", "project", "sh_0.out"),
			filepath.Join("storage", "session.json"),
		} {
			if err := os.MkdirAll(filepath.Join(legacy, filepath.Dir(entry)), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(legacy, entry), []byte("data"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		// PrepareV2DataHome's own check runs before the copy, so check 1 would
		// take the "no legacy store" path instead. Start deleting inside the copy.
		ctx := &removeAtCheckContext{
			Context: context.Background(),
			at:      at + 1,
			remove:  func() { _ = os.RemoveAll(legacy) },
		}
		_, err := PrepareV2DataHome(ctx)
		if ctx.calls < ctx.at {
			// Every check has been exercised; this run deleted nothing.
			if err != nil {
				t.Fatalf("copy without a deletion: %v", err)
			}
			return
		}
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("deleting at context check %d: error = %v, want the vanished store to fail", ctx.at, err)
		}
		if _, statErr := os.Stat(filepath.Join(parent, v2DataHomeDirName, "opencode")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("deleting at context check %d: activated a copy of a vanished store: %v", ctx.at, statErr)
		}
		staging, _ := filepath.Glob(filepath.Join(parent, v2DataHomeDirName, ".opencode-migration-*"))
		if len(staging) != 0 {
			t.Fatalf("deleting at context check %d: left staging behind: %v", ctx.at, staging)
		}
	}
}

// OpenCode can prune thousands of files during one copy, so they share one line.
func TestCopyTreeSummarizesVanishedEntriesInOneWarning(t *testing.T) {
	source, destination := t.TempDir(), t.TempDir()
	const files = 8
	name := func(index int) string { return fmt.Sprintf("sh_%d.out", index) }
	for index := range files {
		if err := os.WriteFile(filepath.Join(source, name(index)), []byte("data"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var logs bytes.Buffer
	previousLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previousLogger) })
	// Checks run in a fixed order: the root, sh_0.out and its two chunk reads.
	// The assertions below fail if check 4 stops landing before the rest are read.
	ctx := &removeAtCheckContext{
		Context: context.Background(),
		at:      4,
		remove: func() {
			for index := 1; index < files; index++ {
				_ = os.Remove(filepath.Join(source, name(index)))
			}
		},
	}
	if err := copyTree(ctx, source, destination); err != nil {
		t.Fatalf("copyTree: %v", err)
	}
	output := logs.String()
	if lines := strings.Count(output, "vanished during migration"); lines != 1 {
		t.Fatalf("logged %d vanished-entry warnings, want one summary: %s", lines, output)
	}
	if !strings.Contains(output, "count=7") {
		t.Fatalf("summary lacks the full count: %s", output)
	}
	if !strings.Contains(output, name(1)) || strings.Contains(output, name(6)) {
		t.Fatalf("summary should name the first %d entries only: %s", maxVanishedLegacyExamples, output)
	}
}

func TestCopyTreeStillFailsOnOtherErrors(t *testing.T) {
	source, destination := t.TempDir(), t.TempDir()
	if err := os.Symlink("missing-target", filepath.Join(source, "dangling")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := copyTree(context.Background(), source, destination); err == nil {
		t.Fatal("copyTree accepted a dangling symlink, want the unsupported-entry error")
	}
}

func TestCopyTreeStopsOnCancel(t *testing.T) {
	source, destination := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(source, "auth.json"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := copyTree(ctx, source, destination); !errors.Is(err, context.Canceled) {
		t.Fatalf("copyTree error = %v, want context canceled", err)
	}
	if _, err := os.Stat(filepath.Join(destination, "auth.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canceled copy created destination file: %v", err)
	}
}

func TestSnapshotSQLiteDatabasePreservesDeadline(t *testing.T) {
	source := filepath.Join(t.TempDir(), "opencode.db")
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(source))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`BEGIN EXCLUSIVE`); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = db.Exec(`ROLLBACK`) }()

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	started := time.Now()
	err = snapshotSQLiteDatabase(ctx, source, filepath.Join(t.TempDir(), "snapshot.db"))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("snapshot error = %v, want deadline", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("snapshot ignored deadline for %s", elapsed)
	}
}
