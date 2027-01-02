package hermes

import (
	"database/sql"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A configured --model/--reasoning is a creation override: Hermes rejects it on
// resume ("Resume retains gateway session policy; creation overrides are
// unsupported on resume"), so the restore command must drop both flags even
// when the session carries them — otherwise the Chat→TUI switch surfaces a
// terminal that dies at startup with the flag-combination error. A fresh
// launch keeps them.
func TestRestoreDropsCreationOverridesLaunchKeeps(t *testing.T) {
	binary := fakeNativeBinary(t)
	data, home := t.TempDir(), t.TempDir()
	dir := sessionDir(data, "ao-1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{"native-home": home, "native-title": "ao-ao-1-abc"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeNativeState(t, home, "20261020_native", "ao-ao-1-abc")

	cfg := ports.AgentConfig{Model: "zai:glm-5.3-flash", Effort: "high"}
	restore, ok, err := New().GetRestoreCommand(t.Context(), ports.RestoreConfig{
		Config:      cfg,
		DataDir:     data,
		Session:     ports.SessionRef{ID: "ao-1", WorkspacePath: "/workspace"},
		Permissions: ports.PermissionModeBypassPermissions,
	})
	if err != nil || !ok {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
	want := []string{binary, "chat", "--cli", "--in", "/workspace", "--continue", "20261020_native", "--yolo"}
	if !slices.Equal(restore, want) {
		t.Fatalf("restore = %v, want %v (no creation overrides)", restore, want)
	}

	if _, err := newSessionTitle(data, "ao-1"); err != nil {
		t.Fatal(err)
	}
	launch, err := New().GetLaunchCommand(t.Context(), ports.LaunchConfig{
		DataDir: data, SessionID: "ao-1", WorkspacePath: "/workspace",
		Config: cfg, Permissions: ports.PermissionModeBypassPermissions,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(launch, "--model") || !slices.Contains(launch, "--reasoning") {
		t.Fatalf("launch = %v, want creation overrides kept", launch)
	}
}

// Gateway-era Hermes creates a titled session with its default model and then
// exits with "creation overrides are unsupported on resume", so a launch with a
// chosen model goes untitled and restore must still find that exact session.
func TestGatewayHermesLaunchWithModelIsUntitledAndRestorable(t *testing.T) {
	binary := fakeNativeBinary(t)
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'Hermes Agent v1.1.1'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	data, home := t.TempDir(), t.TempDir()
	cfg := ports.LaunchConfig{DataDir: data, SessionID: "ao-1", WorkspacePath: "/workspace", Config: ports.AgentConfig{Model: "anthropic:claude-haiku-5-5", Effort: "low"}}
	launch, err := New().GetLaunchCommand(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{binary, "chat", "--cli", "--in", "/workspace", "--model", "anthropic:claude-haiku-5-5", "--reasoning", "low"}; !slices.Equal(launch, want) {
		t.Fatalf("launch = %v, want %v", launch, want)
	}
	env := map[string]string{}
	New().AugmentRuntimeLaunchEnv(env, data, "ao-1", "launch-1")
	if err := os.WriteFile(filepath.Join(sessionDir(data, "ao-1"), "native-home"), []byte(home), 0o600); err != nil {
		t.Fatal(err)
	}

	db, err := sql.Open("sqlite", filepath.Join(home, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, started_at REAL);
CREATE TABLE state_meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT);
INSERT INTO messages(session_id) VALUES('mine');
INSERT INTO sessions VALUES('damaged', NULL, 0), ('damaged env', NULL, 0), ('other', 'Same folder', 1), ('mine', 'Auto title', 2), ('later', NULL, 3);
INSERT INTO state_meta VALUES
('gateway.local_policy.v1:damaged', '{'),
('gateway.local_policy.v1:damaged env', json_object('policy', json_object('client_env_json', '{'))),
('gateway.local_policy.v1:other', json_object('policy', json_object('client_env_json', CAST(json_object('PATH', '/bin') AS TEXT)))),
('gateway.local_policy.v1:mine', json_object('policy', json_object('client_env_json', CAST(json_object('NODE_AO_HERMES_LAUNCH', ?1) AS TEXT)))),
('gateway.local_policy.v1:later', json_object('policy', json_object('client_env_json', CAST(json_object('NODE_AO_HERMES_LAUNCH', ?1) AS TEXT))))`, env["NODE_AO_HERMES_LAUNCH"]); err != nil {
		t.Fatal(err)
	}
	restore, ok, err := New().GetRestoreCommand(t.Context(), ports.RestoreConfig{Config: cfg.Config, DataDir: data, Session: ports.SessionRef{ID: "ao-1", WorkspacePath: "/workspace"}})
	if err != nil || !ok {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
	if want := []string{binary, "chat", "--cli", "--in", "/workspace", "--continue", "mine"}; !slices.Equal(restore, want) {
		t.Fatalf("restore = %v, want %v", restore, want)
	}

	if _, err := db.Exec("DELETE FROM sessions WHERE id IN ('mine', 'later')"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := New().GetRestoreCommand(t.Context(), ports.RestoreConfig{Config: cfg.Config, DataDir: data, Session: ports.SessionRef{ID: "ao-1", WorkspacePath: "/workspace"}}); err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("restore of a conversation deleted in Hermes = %v, want not found", err)
	}

	if _, err := New().GetLaunchCommand(t.Context(), cfg); err != nil {
		t.Fatal(err)
	}
	launched, err := sessionTitle(data, "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	restore, ok, err = New().GetRestoreCommand(t.Context(), ports.RestoreConfig{Config: cfg.Config, DataDir: data, Session: ports.SessionRef{ID: "ao-1", WorkspacePath: "/workspace"}})
	if err != nil || !ok || !slices.Equal(restore, launch) {
		t.Fatalf("restore of a session Hermes pruned before its first message = %v ok=%v err=%v, want %v", restore, ok, err, launch)
	}
	if title, err := sessionTitle(data, "ao-1"); err != nil || title != launched {
		t.Fatalf("title after a restore check = %q err=%v, want %q: a session still starting would lose its conversation", title, err, launched)
	}
}

// Hermes from before the gateway can't store the launch marker, so losing the
// title there would make the session impossible to restore.
func TestPreGatewayHomebrewLaunchWithModelKeepsTitle(t *testing.T) {
	if err := os.Remove(fakeNativeBinary(t)); err != nil {
		t.Fatal(err)
	}
	for _, version := range []string{"0.21.6", "0.22.0", "0.22.1", "0.22.2"} {
		launcher := writeHomebrewKeg(t, "hermes-agent", version, version, "Hermes Agent vunknown (2026.9.24)")
		systemLaunchers = []string{launcher}
		launch, err := New().GetLaunchCommand(t.Context(), ports.LaunchConfig{DataDir: t.TempDir(), SessionID: "ao-1", WorkspacePath: "/workspace", Config: ports.AgentConfig{Model: "m"}})
		if err != nil {
			t.Fatal(err)
		}
		if launch[0] != launcher || !slices.Contains(launch, "--continue") || !slices.Contains(launch, "--model") {
			t.Fatalf("%s launch = %v, want a titled launch with the model", version, launch)
		}
	}
}
