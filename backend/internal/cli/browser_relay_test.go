package cli

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// fakeRelayCloud is AO Cloud's worker side of the Chrome relay.
type fakeRelayCloud struct {
	mu       sync.Mutex
	auths    []string
	commands []chromeRelayCommandDTO
	status   chromeRelayStatusDTO
	result   string
}

func (f *fakeRelayCloud) serve(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.auths = append(f.auths, r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/cloud/v1/worker/chrome-relay":
			_ = json.NewEncoder(w).Encode(f.status)
		case r.Method == http.MethodPost && r.URL.Path == "/api/cloud/v1/worker/chrome-relay/commands":
			var cmd chromeRelayCommandDTO
			_ = json.NewDecoder(r.Body).Decode(&cmd)
			f.commands = append(f.commands, cmd)
			_, _ = w.Write([]byte(f.result))
		case r.Method == http.MethodPost && r.URL.Path == "/api/cloud/v1/worker/chrome-relay/ping":
			_, _ = w.Write([]byte(`{"relayMs":42.5,"hostId":"h_1"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// cloudRelayEnv makes this test process look like a cloud session with the
// relay on.
func cloudRelayEnv(t *testing.T, apiURL string) string {
	t.Helper()
	dir := t.TempDir()
	tokenFile := filepath.Join(dir, "worker-token")
	if err := os.WriteFile(tokenFile, []byte("wtok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envAgentBrowserURL, "")
	t.Setenv(envCloudChromeRelay, "on")
	t.Setenv(envCloudWorkerAPIURL, apiURL+"/api/cloud/v1")
	t.Setenv(envCloudWorkerTokenFile, tokenFile)
	t.Setenv("AO_DATA_DIR", dir)
	t.Setenv("AO_SESSION_ID", "sess-1")
	return dir
}

func TestBrowserRelayTargetChromeThenCommand(t *testing.T) {
	cloud := &fakeRelayCloud{
		status: chromeRelayStatusDTO{Available: true, HostOnline: true, ChromeConnected: true, ClientVersion: "1.2.3"},
		result: `{"requestId":"r1","ok":true,"result":{"value":"https://example.com/"},"timings":{"totalMs":80,"hostMs":12}}`,
	}
	srv := cloud.serve(t)
	dir := cloudRelayEnv(t, srv.URL)

	out, _, err := executeCLIRoot(t, Deps{}, "browser", "target", "chrome")
	if err != nil {
		t.Fatalf("target chrome: %v", err)
	}
	if !strings.Contains(out, "your Chrome on your own machine (Chrome relay), connected") {
		t.Fatalf("target output = %q", out)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, chromeRelayTargetFile)); strings.TrimSpace(string(b)) != "chrome" {
		t.Fatalf("target file = %q", b)
	}

	if _, _, err := executeCLIRoot(t, Deps{}, "browser", "get", "url"); err != nil {
		t.Fatalf("get url: %v", err)
	}
	if len(cloud.commands) != 1 || cloud.commands[0].Action != "get" || cloud.commands[0].Args["property"] != "url" || cloud.commands[0].TimeoutMs <= 0 {
		t.Fatalf("commands = %+v", cloud.commands)
	}
	for _, auth := range cloud.auths {
		if auth != "Worker wtok" {
			t.Fatalf("authorization = %q", auth)
		}
	}

	out, _, err = executeCLIRoot(t, Deps{}, "browser", "status", "--json")
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	var status browserStatusDTO
	if err := json.Unmarshal([]byte(out), &status); err != nil || !status.Connected || status.Transport != chromeRelayTransport || status.Target != "chrome" || status.Profile == nil || status.Profile.ProfileName != "your Chrome" {
		t.Fatalf("status = %s (%v)", out, err)
	}
}

func TestBrowserRelayTargetChromeWhileOffline(t *testing.T) {
	cloud := &fakeRelayCloud{status: chromeRelayStatusDTO{Available: true}}
	cloudRelayEnv(t, cloud.serve(t).URL)
	out, _, err := executeCLIRoot(t, Deps{}, "browser", "target", "chrome")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "not connected") || !strings.Contains(out, "Chrome relay on") {
		t.Fatalf("output = %q", out)
	}
}

func TestBrowserRelayReportsTheBrowserError(t *testing.T) {
	cloud := &fakeRelayCloud{result: `{"requestId":"r9","ok":false,"error":{"code":"BROWSER_CHROME_CONSENT_DENIED","message":"The user did not allow this session in Chrome"},"timings":{"totalMs":5,"hostMs":1}}`}
	dir := cloudRelayEnv(t, cloud.serve(t).URL)
	if err := os.WriteFile(filepath.Join(dir, chromeRelayTargetFile), []byte("chrome\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, err := executeCLIRoot(t, Deps{}, "browser", "get", "url")
	if err == nil || !strings.Contains(err.Error(), "BROWSER_CHROME_CONSENT_DENIED") || !strings.Contains(err.Error(), "r9") {
		t.Fatalf("err = %v", err)
	}
}

func TestBrowserRelayUnavailableDeployment(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(srv.Close)
	dir := cloudRelayEnv(t, srv.URL)
	_, _, err := executeCLIRoot(t, Deps{}, "browser", "target", "chrome")
	if err == nil || !strings.Contains(err.Error(), "chrome_relay_unavailable") {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, chromeRelayTargetFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a failed selection left Chrome selected: %v", err)
	}
}

func TestBrowserRelayBackToPanelLeavesTheRelay(t *testing.T) {
	cloud := &fakeRelayCloud{}
	dir := cloudRelayEnv(t, cloud.serve(t).URL)
	relay, err := chromeRelayFromEnv(os.Getenv)
	if err != nil || relay == nil {
		t.Fatalf("relay = %v, err = %v", relay, err)
	}
	if err := relay.setTarget("chrome"); err != nil {
		t.Fatal(err)
	}
	if _, handled, err := relay.target(context.Background(), map[string]any{"target": "panel"}); handled || err != nil {
		t.Fatalf("handled = %v, err = %v", handled, err)
	}
	if _, err := os.Stat(filepath.Join(dir, chromeRelayTargetFile)); !os.IsNotExist(err) {
		t.Fatalf("target file still there: %v", err)
	}
	if _, handled, err := relay.target(context.Background(), map[string]any{"target": "firefox"}); !handled || err == nil {
		t.Fatalf("firefox: handled = %v, err = %v", handled, err)
	}
	if len(cloud.commands) != 0 {
		t.Fatalf("commands = %+v", cloud.commands)
	}
}

func TestChromeRelayFromEnv(t *testing.T) {
	env := func(values map[string]string) func(string) string {
		return func(key string) string { return values[key] }
	}
	cloudEnv := map[string]string{
		envCloudWorkerAPIURL:    "https://api.example.com/api/cloud/v1/",
		envCloudWorkerTokenFile: "/run/token",
		"AO_DATA_DIR":           "/data",
	}
	if relay, err := chromeRelayFromEnv(env(cloudEnv)); relay != nil || err != nil {
		t.Fatalf("off: relay = %v, err = %v", relay, err)
	}
	// A local session inherits the daemon's own relay switch: not a cloud
	// session, so no relay and no error.
	if relay, err := chromeRelayFromEnv(env(map[string]string{envCloudChromeRelay: "on", "AO_DATA_DIR": "/data"})); relay != nil || err != nil {
		t.Fatalf("local session: relay = %v, err = %v", relay, err)
	}
	cloudEnv[envCloudChromeRelay] = "on"
	relay, err := chromeRelayFromEnv(env(cloudEnv))
	if err != nil || relay.apiURL != "https://api.example.com/api/cloud/v1" || relay.targetPath != filepath.Join("/data", chromeRelayTargetFile) {
		t.Fatalf("on: relay = %+v, err = %v", relay, err)
	}
	for name, change := range map[string][2]string{
		"bad toggle":    {envCloudChromeRelay, "maybe"},
		"clear http":    {envCloudWorkerAPIURL, "http://api.example.com/api/cloud/v1"},
		"unparseable":   {envCloudWorkerAPIURL, "://"},
		"no data dir":   {"AO_DATA_DIR", ""},
		"ftp is no api": {envCloudWorkerAPIURL, "ftp://api.example.com"},
	} {
		values := map[string]string{}
		for k, v := range cloudEnv {
			values[k] = v
		}
		values[change[0]] = change[1]
		if _, err := chromeRelayFromEnv(env(values)); err == nil {
			t.Errorf("%s: want an error", name)
		}
	}
}

func TestBrowserRelayLatency(t *testing.T) {
	cloud := &fakeRelayCloud{result: `{"requestId":"r1","ok":true,"result":{"value":"https://example.com/"},"timings":{"totalMs":30,"hostMs":7.5}}`}
	cloudRelayEnv(t, cloud.serve(t).URL)
	out, _, err := executeCLIRoot(t, Deps{}, "browser", "relay", "latency", "--count", "5", "--chrome", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var report relayLatencyReport
	if err := json.Unmarshal([]byte(out), &report); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if report.Count != 5 || report.RelayHop.P50Ms != 42.5 || report.Chrome == nil || report.ChromeHost.MaxMs != 7.5 || report.Relay.MinMs <= 0 {
		t.Fatalf("report = %+v", report)
	}
	if len(cloud.commands) != 5 {
		t.Fatalf("chrome commands = %d", len(cloud.commands))
	}

	out, _, err = executeCLIRoot(t, Deps{}, "browser", "relay", "latency", "--count", "3")
	if err != nil || !strings.Contains(out, "AO Cloud <-> your machine: min 42.5 ms") || strings.Contains(out, "get url") {
		t.Fatalf("text output = %q, err = %v", out, err)
	}
	if _, _, err := executeCLIRoot(t, Deps{}, "browser", "relay", "latency", "--count", "0"); err == nil {
		t.Fatal("--count 0: want an error")
	}
}

func TestBrowserRelayLatencyNeedsTheRelay(t *testing.T) {
	t.Setenv(envAgentBrowserURL, "")
	t.Setenv(envCloudChromeRelay, "")
	if _, _, err := executeCLIRoot(t, Deps{}, "browser", "relay", "latency"); err == nil || !strings.Contains(err.Error(), "relay is off") {
		t.Fatalf("err = %v", err)
	}
}
