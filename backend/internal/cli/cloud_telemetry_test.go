package cli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	telemetryadapter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry"
)

type capturedEvents struct {
	mu     sync.Mutex
	bodies []map[string]any
	raw    []string
}

func (c *capturedEvents) add(body []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var m map[string]any
	_ = json.Unmarshal(body, &m)
	c.bodies = append(c.bodies, m)
	c.raw = append(c.raw, string(body))
}

func (c *capturedEvents) named(name string) []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []map[string]any
	for _, b := range c.bodies {
		if b["event"] == name {
			out = append(out, b)
		}
	}
	return out
}

func (c *capturedEvents) all() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return strings.Join(c.raw, "\n")
}

// fakeDaemonTelemetry runs a daemon that records CLI cloud events.
func fakeDaemonTelemetry(t *testing.T, cfg testConfig) *capturedEvents {
	t.Helper()
	events := &capturedEvents{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path == cliCloudTelemetryPath {
			events.add(body)
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
	return events
}

// fakePostHog records direct captures and lets a dev build send them.
func fakePostHog(t *testing.T) *capturedEvents {
	t.Helper()
	events := &capturedEvents{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path == "/capture/" {
			events.add(body)
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)
	prevHost, prevAllowed := cliTelemetryPostHogHost, cliTelemetryDirectAllowed
	cliTelemetryPostHogHost = srv.URL
	cliTelemetryDirectAllowed = func() bool { return true }
	t.Cleanup(func() { cliTelemetryPostHogHost, cliTelemetryDirectAllowed = prevHost, prevAllowed })
	for _, key := range []string{"DO_NOT_TRACK", "AO_TELEMETRY_REMOTE", "AO_TELEMETRY_POSTHOG_HOST", "AO_TELEMETRY_POSTHOG_KEY"} {
		t.Setenv(key, "")
	}
	return events
}

func runAlive(t *testing.T, stdin string, args ...string) (string, error) {
	t.Helper()
	out, _, err := executeCLI(t, Deps{In: strings.NewReader(stdin), ProcessAlive: func(int) bool { return true }}, args...)
	return out, err
}

func TestCloudTelemetryGoesThroughTheDaemonWithoutArguments(t *testing.T) {
	f, cfg := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	events := fakeDaemonTelemetry(t, cfg)
	envPath := orgBase + "/projects/" + fakeProjectID + "/environment"
	f.json("GET "+envPath, 200, map[string]any{"editable": true, "variables": []any{}})
	f.json("PUT "+envPath, 200, map[string]any{"editable": true, "variables": []any{}})
	if _, err := runAlive(t, "super-secret-value", "cloud", "project", "env", "set", fakeProjectID, "SECRET_NAME_X", "-"); err != nil {
		t.Fatal(err)
	}
	got := events.named("ao.cli.cloud_command")
	if len(got) != 1 {
		t.Fatalf("events = %s", events.all())
	}
	ev := got[0]
	props := ev["properties"].(map[string]any)
	if props["command"] != "cloud project env set" || props["outcome"] != "ok" || props["auth_kind"] != "cli_token" || ev["distinctId"] != "user_01ABC" || ev["orgId"] != fakeOrgID {
		t.Fatalf("event = %v", ev)
	}
	for _, leak := range []string{"super-secret", "SECRET_NAME_X", fakeProjectID, "me@example.com", "aoa_", "aor_"} {
		if strings.Contains(events.all(), leak) {
			t.Fatalf("telemetry carries %q: %s", leak, events.all())
		}
	}
	for key := range props {
		switch key {
		case "command", "outcome", "error_code", "duration_ms", "auth_kind", "client_context", "org_kind", "client_version", "os", "arch":
		default:
			t.Fatalf("unexpected property %q", key)
		}
	}
}

func TestCloudSessionCreatedEvent(t *testing.T) {
	f, cfg := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	events := fakeDaemonTelemetry(t, cfg)
	f.json("POST "+orgBase+"/sessions", 201, map[string]any{"session": cloudSessionJSON(nil)})
	if _, err := runAlive(t, "", "spawn", "--cloud", "--project", fakeProjectID, "--agent", "codex", "--prompt", "a private prompt", "--name", "Private title"); err != nil {
		t.Fatal(err)
	}
	created := events.named("ao.cli.cloud_session_created")
	if len(created) != 1 {
		t.Fatalf("events = %s", events.all())
	}
	props := created[0]["properties"].(map[string]any)
	if props["entry"] != "spawn_cloud" || props["kind"] != "worker" || props["harness"] != "codex" || props["interface"] != "chat" {
		t.Fatalf("created = %v", props)
	}
	if cmd := events.named("ao.cli.cloud_command"); len(cmd) != 1 || cmd[0]["properties"].(map[string]any)["command"] != "spawn" {
		t.Fatalf("command events = %s", events.all())
	}
	if strings.Contains(events.all(), "private") {
		t.Fatalf("telemetry carries the prompt or title: %s", events.all())
	}
}

func TestCloudTelemetryUsageErrorIsReportedOnce(t *testing.T) {
	f, cfg := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	events := fakeDaemonTelemetry(t, cfg)
	for _, args := range [][]string{
		{"cloud", "session", "create", "--nope"},
		{"cloud", "session", "create", "--project", fakeProjectID},
	} {
		_, _, _ = executeCLIRoot(t, Deps{ProcessAlive: func(int) bool { return true }}, args...)
	}
	got := events.named("ao.cli.cloud_command")
	if len(got) != 2 {
		t.Fatalf("events = %s", events.all())
	}
	for _, ev := range got {
		if p := ev["properties"].(map[string]any); p["outcome"] != "usage_error" || p["command"] != "cloud session create" {
			t.Fatalf("event = %v", ev)
		}
	}
}

func TestCloudTelemetryDirectWithoutADaemon(t *testing.T) {
	f, cfg := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	posthog := fakePostHog(t)
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	if _, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
		t.Fatal(err)
	}
	got := posthog.named("ao.cli.cloud_command")
	if len(got) != 1 {
		t.Fatalf("captures = %s", posthog.all())
	}
	ev := got[0]
	props := ev["properties"].(map[string]any)
	groups, _ := props["$groups"].(map[string]any)
	if ev["api_key"] != servePostHogKey || ev["distinct_id"] != "user_01ABC" || props["client"] != "cli" || groups["organization"] != fakeOrgID || props["command"] != "cloud limits get" {
		t.Fatalf("capture = %v", ev)
	}

	// A service key is a hashed key id, never the key, with its org.
	t.Setenv(cloudAPIKeyEnv, fakeServiceKy)
	f.json("GET /api/cloud/v1/orgs/"+fakeOrg2ID+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	if _, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
		t.Fatal(err)
	}
	got = posthog.named("ao.cli.cloud_command")
	sum := sha256.Sum256([]byte(fakeKeyID))
	if ev := got[len(got)-1]; ev["distinct_id"] != "svckey_"+hex.EncodeToString(sum[:])[:16] || ev["properties"].(map[string]any)["auth_kind"] != "service_key" {
		t.Fatalf("service key capture = %v", ev)
	}
	if strings.Contains(posthog.all(), fakeServiceKy) || strings.Contains(posthog.all(), fakeKeyID) {
		t.Fatal("telemetry carries the key or its id")
	}

	// Signed out, the event is this install's, the same id the daemon uses.
	t.Setenv(cloudAPIKeyEnv, "")
	if _, err := deleteCloudAuth(); err != nil {
		t.Fatal(err)
	}
	_, _, _ = runCloud(t, "cloud", "session", "ls")
	install, err := telemetryadapter.LoadOrCreateInstallID(cfg.dataDir)
	if err != nil {
		t.Fatal(err)
	}
	got = posthog.named("ao.cli.cloud_command")
	if ev := got[len(got)-1]; ev["distinct_id"] != install || ev["properties"].(map[string]any)["outcome"] != "needs_user" {
		t.Fatalf("signed-out capture = %v (install %s)", ev, install)
	}
}

func TestCloudTelemetryHonoursOptOut(t *testing.T) {
	for name, optOut := range map[string]func(t *testing.T, cfg testConfig){
		"DO_NOT_TRACK":        func(t *testing.T, _ testConfig) { t.Setenv("DO_NOT_TRACK", "1") },
		"AO_TELEMETRY_REMOTE": func(t *testing.T, _ testConfig) { t.Setenv("AO_TELEMETRY_REMOTE", "off") },
		"the app's switch": func(t *testing.T, cfg testConfig) {
			if err := os.MkdirAll(cfg.dataDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(cfg.dataDir, telemetryadapter.OptOutFile), nil, 0o600); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f, cfg := cloudEnv(t)
			f.signInCLI(t, fakeOrgID)
			posthog := fakePostHog(t)
			optOut(t, cfg)
			f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
			if _, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
				t.Fatal(err)
			}
			if all := posthog.all(); all != "" {
				t.Fatalf("captured while opted out: %s", all)
			}
		})
	}
}

func TestDevBuildsNeverSendDirectly(t *testing.T) {
	f, _ := cloudEnv(t)
	f.signInCLI(t, fakeOrgID)
	posthog := fakePostHog(t)
	cliTelemetryDirectAllowed = func() bool { return Version != "" && Version != "dev" }
	f.json("GET "+orgBase+"/limits", 200, map[string]any{"maxActiveSessions": nil, "maxSessionMinutesPerDay": nil})
	if _, _, err := runCloud(t, "cloud", "limits", "get"); err != nil {
		t.Fatal(err)
	}
	if posthog.all() != "" {
		t.Fatal("a dev build sent telemetry")
	}
}

func TestDirectTelemetryDailyCap(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < cliCloudDirectDailyCap; i++ {
		if !reserveDirectTelemetry(dir, "ao.cli.login", testNowUTC()) {
			t.Fatalf("refused at %d", i)
		}
	}
	if reserveDirectTelemetry(dir, "ao.cli.login", testNowUTC()) {
		t.Fatal("over the daily cap")
	}
	if !reserveDirectTelemetry(dir, "ao.cli.cloud_command", testNowUTC()) {
		t.Fatal("the cap is per event name")
	}
	if !reserveDirectTelemetry(dir, "ao.cli.login", testNowUTC().Add(24*3600e9)) {
		t.Fatal("a new UTC day starts a new count")
	}
}

func testNowUTC() time.Time { return time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC) }
