package daemon

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
)

func TestPublishRemoteHostAddressUsesScopedDigestWithoutRedirects(t *testing.T) {
	hash := strings.Repeat("a", 64)
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		if r.URL.Path != "/api/cloud/v1/remote-hosts/h_test/address" || r.Header.Get("Authorization") != "Bearer "+hash {
			t.Errorf("unexpected request: %s %s", r.URL.Path, r.Header.Get("Authorization"))
		}
		if !strings.Contains(r.Header.Get("X-AO-Host-Signature"), ".") {
			t.Errorf("unsigned publish: %q", r.Header.Get("X-AO-Host-Signature"))
		}
		var input struct {
			URL string `json:"url"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.URL != "https://new.example.com:443" {
			t.Errorf("unexpected address: %+v (%v)", input, err)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	if _, err := publishRemoteHostAddress(context.Background(), srv.Client(), srv.URL, "h_test", "https://new.example.com:443", hash, filepath.Join(t.TempDir(), "mobile", "config.json")); err != nil {
		t.Fatal(err)
	}
	if !called {
		t.Fatal("address was not published")
	}
}

func TestBotKeyActiveStopsOnlyOnAClearNo(t *testing.T) {
	hash := strings.Repeat("a", 64)
	for _, tc := range []struct {
		name, hash, body string
		status           int
		want             bool
	}{
		{"active", hash, `{"active":true}`, http.StatusOK, true},
		{"revoked", hash, `{"active":false}`, http.StatusOK, false},
		{"not listed", hash, `{"code":"unauthorized"}`, http.StatusUnauthorized, false},
		{"older AO Cloud", hash, "404 page not found", http.StatusNotFound, true},
		{"AO Cloud down", hash, "", http.StatusBadGateway, true},
		{"not linked", "", `{"active":true}`, http.StatusOK, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := mobilebridge.Path(t.TempDir())
			if err := mobilebridge.Save(path, mobilebridge.State{Enabled: true, Password: "secret12", AccountTokenHash: tc.hash}); err != nil {
				t.Fatal(err)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.URL.Path != "/api/cloud/v1/remote-hosts/h_test/bots/key-1" ||
					r.Header.Get("Authorization") != "Bearer "+hash || !strings.Contains(r.Header.Get("X-AO-Host-Signature"), ".") {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer srv.Close()
			if got := botKeyActive(context.Background(), srv.Client(), srv.URL, "h_test", "key-1", path); got != tc.want {
				t.Fatalf("active = %v, want %v", got, tc.want)
			}
		})
	}
}

type fakeQuickTunnel struct{}

func (fakeQuickTunnel) Start(int) {}
func (fakeQuickTunnel) Stop()     {}
func (fakeQuickTunnel) Endpoint() *mobilebridge.TunnelEndpoint {
	return &mobilebridge.TunnelEndpoint{Ready: true, Hostname: "quick.trycloudflare.com"}
}
func (fakeQuickTunnel) Status() mobilebridge.TunnelStatus { return mobilebridge.TunnelStatus{} }

// AO Cloud answers one 401 for a link no account lists and for a listed one
// whose signature it does not accept, so status reports a refused link, not a
// missing listing. A link that then reaches AO Cloud nudges the publisher
// through remote access, so the refusal clears without waiting out its
// backoff, even at the same address and token (#7976).
func TestAddressPublisherReportsARefusedLinkUntilALinkNudgesIt(t *testing.T) {
	path := mobilebridge.Path(t.TempDir())
	if err := mobilebridge.Save(path, mobilebridge.State{Enabled: true, Password: "secret12", AccountTokenHash: strings.Repeat("a", 64)}); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	listed := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if !listed {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":"unauthorized"}`))
			return
		}
		w.Header().Set("X-AO-Slack", "1")
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	var changes atomic.Int32
	slack := slackOffer{path: filepath.Join(t.TempDir(), "slack-offered"), controlPlaneURL: srv.URL, changed: func() { changes.Add(1) }}
	none := func() []string { return nil }
	bridge := &controllers.BridgeService{
		LAN: &fakeLAN{started: true, port: 3011}, ConfigPath: path, HostID: "h_test",
		Tunnel: fakeQuickTunnel{}, PickLANHosts: none, PickTailscaleHosts: none,
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runRemoteHostAddressPublisher(ctx, bridge, slack, slog.New(slog.NewTextHandler(io.Discard, nil)))

	waitFor := func(want bool) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for bridge.Status().AccountLinkRefused != want {
			if time.Now().After(deadline) {
				t.Fatalf("accountLinkRefused never became %v", want)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	waitFor(true)
	if slack.offered() {
		t.Fatal("Slack is offered before AO Cloud said so")
	}
	mu.Lock()
	listed = true
	mu.Unlock()
	if _, err := bridge.StartRemoteAccess(); err != nil {
		t.Fatal(err)
	}
	waitFor(false)
	for deadline := time.Now().Add(5 * time.Second); !slack.offered(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("Slack is not offered")
		}
	}
	if (slackOffer{path: slack.path, controlPlaneURL: "https://other.example"}).offered() {
		t.Fatal("another control plane's offer counts")
	}
	// One refusal can pass, so it says nothing about Slack.
	mu.Lock()
	listed = false
	mu.Unlock()
	if _, err := bridge.StartRemoteAccess(); err != nil {
		t.Fatal(err)
	}
	waitFor(true)
	if !slack.offered() || changes.Load() != 1 {
		t.Fatalf("a refused address withdrew Slack, or prompts were told %d times", changes.Load())
	}
	// An unlinked computer has no Slack bots, whatever AO Cloud last said.
	if err := mobilebridge.Save(path, mobilebridge.State{Enabled: true, Password: "secret12"}); err != nil {
		t.Fatal(err)
	}
	if _, err := bridge.StartRemoteAccess(); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(5 * time.Second); slack.offered() || changes.Load() != 2; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("offered = %v after unlinking, told %d times", slack.offered(), changes.Load())
		}
	}
}

func TestAccountListingAddressIsTheTailnetWhileUseTailscaleIsOn(t *testing.T) {
	path := mobilebridge.Path(t.TempDir())
	none := func() []string { return nil }
	bridge := &controllers.BridgeService{
		LAN: &fakeLAN{started: true, port: 3011}, ConfigPath: path, HostID: "h_test",
		Tunnel: fakeQuickTunnel{}, PickLANHosts: none, PickTailscaleHosts: none,
		QueryTS: func() mobilebridge.TailscaleInfo {
			return mobilebridge.TailscaleInfo{Name: "mac.tail1234.ts.net", CertsEnabled: true}
		},
		ServeTarget: func() int { return 3011 },
	}
	hash := strings.Repeat("a", 64)
	for _, tc := range []struct {
		useTailscale bool
		want         string
	}{
		{false, "https://quick.trycloudflare.com:443"},
		{true, "https://mac.tail1234.ts.net"},
	} {
		state := mobilebridge.State{Enabled: true, Password: "secret12", AccountTokenHash: hash, SecurePairing: true, UseTailscale: tc.useTailscale, NoPublicTunnel: tc.useTailscale}
		if err := mobilebridge.Save(path, state); err != nil {
			t.Fatal(err)
		}
		if got, gotHash := accountListingAddress(bridge); got != tc.want || gotHash != hash {
			t.Errorf("useTailscale=%v: got %q, %q; want %q", tc.useTailscale, got, gotHash, tc.want)
		}
	}
}
