package telemetry

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func writeInstallID(t *testing.T, dir string, modTime time.Time) {
	t.Helper()
	file := filepath.Join(dir, installIDFile)
	if err := os.WriteFile(file, []byte("ins_test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(file, modTime, modTime); err != nil {
		t.Fatal(err)
	}
}

func TestFirstVersionRecordedOnceForNewInstall(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	writeInstallID(t, dir, now.Add(-time.Hour))
	if got := loadOrRecordFirstVersion(dir, "0.15.8", now); got != "0.15.8" {
		t.Fatalf("first run = %q, want 0.15.8", got)
	}
	// An update keeps the version the install started on.
	if got := loadOrRecordFirstVersion(dir, "0.16.0", now); got != "0.15.8" {
		t.Fatalf("after update = %q, want 0.15.8", got)
	}
	raw, err := os.ReadFile(filepath.Join(dir, firstVersionFile))
	if err != nil || string(raw) != "0.15.8\n" {
		t.Fatalf("file = %q, %v", raw, err)
	}
}

func TestFirstVersionNotGuessedForExistingInstall(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	writeInstallID(t, dir, now.Add(-48*time.Hour))
	if got := loadOrRecordFirstVersion(dir, "0.16.0", now); got != "" {
		t.Fatalf("existing install = %q, want unknown", got)
	}
	if _, err := os.Stat(filepath.Join(dir, firstVersionFile)); !os.IsNotExist(err) {
		t.Fatalf("an existing install must not record its current version as first: %v", err)
	}
}

func TestFirstVersionNotRecordedForFutureInstallID(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	writeInstallID(t, dir, now.Add(time.Hour))
	if got := loadOrRecordFirstVersion(dir, "0.16.0", now); got != "" {
		t.Fatalf("future install ID = %q, want unknown", got)
	}
}

func TestPostHogGitHubOnlyInstallGetsNoFirstVersionPersonProperty(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, firstVersionFile), []byte("0.15.2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sink, err := NewPostHogSink(dir, "phc_test", "https://us.i.posthog.com", "0.16.0", "", roundTripClient(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close(context.Background()) }()
	sink.ident.githubLogin = "octocat"
	props := sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started", Source: "daemon"})
	if _, ok := props["$set"]; !ok {
		t.Fatalf("$set = missing, want the GitHub login person update")
	}
	if _, ok := props["$set_once"]; ok {
		t.Fatalf("$set_once = %#v, want none without an AO Cloud sign-in", props["$set_once"])
	}
}

func TestFirstVersionNotRecordedAfterAnOlderBuildRan(t *testing.T) {
	// An install made by an earlier build that updates on its first day must not
	// record the new version as its first.
	for _, marker := range olderBuildMarkers {
		dir := t.TempDir()
		now := time.Now()
		writeInstallID(t, dir, now.Add(-time.Hour))
		if err := os.WriteFile(filepath.Join(dir, marker), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := loadOrRecordFirstVersion(dir, "0.16.0", now); got != "" {
			t.Fatalf("with %s present = %q, want unknown", marker, got)
		}
	}
}

func TestFirstVersionReplacesEmptyFileOnlyWhileNew(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	writeInstallID(t, dir, now.Add(-time.Hour))
	file := filepath.Join(dir, firstVersionFile)
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := loadOrRecordFirstVersion(dir, "0.16.0", now); got != "0.16.0" {
		t.Fatalf("empty file on a new install = %q, want 0.16.0", got)
	}

	old := t.TempDir()
	writeInstallID(t, old, now.Add(-48*time.Hour))
	if err := os.WriteFile(filepath.Join(old, firstVersionFile), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := loadOrRecordFirstVersion(old, "0.16.0", now); got != "" {
		t.Fatalf("empty file on an old install = %q, want unknown", got)
	}
}

func TestFirstVersionRejectsInvalidValues(t *testing.T) {
	now := time.Now()
	for _, version := range []string{"", "unknown", "dev", "1.2", "1.2.3 rm -rf"} {
		dir := t.TempDir()
		writeInstallID(t, dir, now)
		if got := loadOrRecordFirstVersion(dir, version, now); got != "" {
			t.Fatalf("version %q recorded as %q", version, got)
		}
	}
	dir := t.TempDir()
	writeInstallID(t, dir, now)
	if err := os.WriteFile(filepath.Join(dir, firstVersionFile), []byte("not a version\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := loadOrRecordFirstVersion(dir, "0.16.0", now); got != "" {
		t.Fatalf("invalid file = %q, want omitted", got)
	}
	if got := loadOrRecordFirstVersion(dir, "0.16.0-nightly.202612030602", now); got != "" {
		t.Fatalf("invalid file must not be replaced, got %q", got)
	}
}

func TestPostHogPropertiesCarryFirstAppVersion(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, firstVersionFile), []byte("0.15.2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sink, err := NewPostHogSink(dir, "phc_test", "https://us.i.posthog.com", "0.16.0", "", roundTripClient(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close(context.Background()) }()
	props := sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started", Source: "daemon"})
	if props["first_app_version"] != "0.15.2" || props["app_version"] != "0.16.0" {
		t.Fatalf("first_app_version = %#v, app_version = %#v", props["first_app_version"], props["app_version"])
	}
	if _, ok := props["$set_once"]; ok {
		t.Fatal("an anonymous install must not send person properties")
	}
	sink.ident.cloudUserID, sink.ident.cloudUserKnown = "user_123", true
	props = sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started", Source: "daemon"})
	setOnce, _ := props["$set_once"].(map[string]any)
	if setOnce["first_app_version"] != "0.15.2" {
		t.Fatalf("$set_once = %#v, want first_app_version", props["$set_once"])
	}
}

func TestNewPostHogSinkRecordsFirstVersionOnFreshInstall(t *testing.T) {
	dir := t.TempDir()
	sink, err := NewPostHogSink(dir, "phc_test", "https://us.i.posthog.com", "0.16.0", "", roundTripClient(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close(context.Background()) }()
	if got := sink.properties(ports.TelemetryEvent{Name: "ao.daemon.started", Source: "daemon"})["first_app_version"]; got != "0.16.0" {
		t.Fatalf("first_app_version = %#v, want 0.16.0", got)
	}
}
