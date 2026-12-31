package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
)

const (
	linkTestToken   = "abababababababababababababababababababababababababababababababab"
	linkTestHostKey = "kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk"
	linkFixedHost   = "h-abc.useao.dev"
	linkQuickHost   = "quick.trycloudflare.com"
	linkTailnetHost = "build-vm.tail1.ts.net"
)

// linkFixture fakes the three parties of `ao login` and `ao remote on`: the
// local daemon, WorkOS's device sign-in, and AO Cloud's account machine list.
type linkFixture struct {
	mu sync.Mutex
	// Daemon.
	noDaemon                                                                   bool
	enabled, loopbackOnly, noPublicTunnel, tunnel, fixed, linked, useTailscale bool
	accountOwner, appAccount                                                   string
	unlinkFails                                                                bool
	// AO Cloud.
	listed           string // JSON for the account's hosts
	fixedAddresses   bool
	refuseWithoutURL string // "<status> <code>" AO Cloud answers a registration without url
	connectorStuck   bool   // never gets its fixed address
	registrations    []map[string]string
	// WorkOS answers to each poll; the last one repeats.
	polls []string
	// WorkOS: the refresh token it accepts now; each use rotates it.
	refresh   string
	refreshes int
	cloudURL  string
}

func (f *linkFixture) start(t *testing.T) {
	t.Helper()
	cfg := setConfigEnv(t)
	if f.listed == "" {
		f.listed = "[]"
	}
	if len(f.polls) == 0 {
		f.polls = []string{"ok"}
	}
	cloud := httptest.NewServer(http.HandlerFunc(f.cloud))
	t.Cleanup(cloud.Close)
	f.cloudURL = cloud.URL
	if f.noDaemon {
		t.Setenv("AO_CLOUD_CONTROL_PLANE_URL", cloud.URL)
	} else {
		daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { f.daemon(w, r, cloud.URL) }))
		t.Cleanup(daemon.Close)
		writeRunFileFor(t, cfg, daemon)
	}
	workos := httptest.NewServer(http.HandlerFunc(f.workos))
	t.Cleanup(workos.Close)
	previous := workOSAPIBase
	workOSAPIBase = workos.URL
	t.Cleanup(func() { workOSAPIBase = previous })
}

// signIn saves a sign-in as `ao login` leaves it.
func (f *linkFixture) signIn(t *testing.T, hosts ...accountHost) {
	t.Helper()
	f.refresh = "refresh-1"
	if err := writeCLILogin(&cliLogin{CloudURL: f.cloudURL, ClientID: defaultWorkOSClientID, RefreshToken: "refresh-1", UserID: "user_1", Email: "me@example.com", Hosts: hosts}); err != nil {
		t.Fatal(err)
	}
}

func (f *linkFixture) exec(t *testing.T, args ...string) (string, error) {
	t.Helper()
	deps := (&fakeClock{}).deps()
	deps.ProcessAlive = func(int) bool { return true }
	out, _, err := executeCLI(t, deps, args...)
	if strings.Contains(out, "pairing-secret") || strings.Contains(out, linkTestToken) {
		t.Fatalf("output leaks a credential: %q", out)
	}
	return out, err
}

func (f *linkFixture) run(t *testing.T, args ...string) (string, error) {
	t.Helper()
	f.start(t)
	return f.exec(t, append([]string{"login", "--no-qr"}, args...)...)
}

func (f *linkFixture) remoteOn(t *testing.T, args ...string) (string, error) {
	t.Helper()
	f.start(t)
	return f.exec(t, append([]string{"remote", "on", "--no-qr"}, args...)...)
}

func (f *linkFixture) daemon(w http.ResponseWriter, r *http.Request, cloudURL string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	switch r.Method + " " + r.URL.Path {
	case "GET /api/v1/settings":
		_ = json.NewEncoder(w).Encode(map[string]string{"cloudControlPlaneUrl": cloudURL})
		return
	case "GET /api/v1/mobile/status":
	case "POST /api/v1/mobile/enable-tunnel-only":
		f.enabled, f.loopbackOnly, f.noPublicTunnel, f.tunnel = true, true, false, true
	case "POST /api/v1/mobile/enable-lan-only":
		f.enabled, f.loopbackOnly, f.noPublicTunnel = true, false, true
	case "POST /api/v1/mobile/remote-access":
		if f.enabled && !f.useTailscale {
			f.tunnel, f.noPublicTunnel = true, false
		}
	case "POST /api/v1/mobile/disable":
		f.enabled, f.tunnel = false, false
	case "GET /api/v1/telemetry/identity":
		app := map[string]any{"cloudUserId": f.appAccount}
		if f.appAccount != "" {
			app["isSignedIn"] = true
		}
		_ = json.NewEncoder(w).Encode(app)
		return
	case "DELETE /api/v1/mobile/devices/account":
		if f.unlinkFails {
			http.Error(w, `{"error":"internal","message":"Could not remove device"}`, http.StatusInternalServerError)
			return
		}
		f.linked = false
		w.WriteHeader(http.StatusNoContent)
		return
	case "POST /api/v1/mobile/regenerate":
		f.linked = false
	case "POST /api/v1/mobile/pairing-code":
		_, _ = io.WriteString(w, `{"code":"Code1234","expiresAt":"2099-01-01T00:00:00Z"}`)
		return
	case "POST /api/v1/remote-host/account-token":
		if r.Header.Get("Authorization") != "Bearer pairing-secret" || r.Header.Get("X-AO-Account-ID") != "user_1" {
			http.Error(w, `{"error":"forbidden"}`, http.StatusForbidden)
			return
		}
		f.linked = true
		_ = json.NewEncoder(w).Encode(map[string]string{"hostId": "h_vm", "token": linkTestToken, "hostKey": linkTestHostKey})
		return
	default:
		http.NotFound(w, r)
		return
	}
	endpoints := []map[string]any{}
	if f.tunnel {
		host := linkQuickHost
		if f.fixed {
			host = linkFixedHost
		}
		endpoints = append(endpoints, map[string]any{"kind": "tunnel", "host": host, "port": 443, "secure": true})
	}
	if f.enabled && f.useTailscale {
		endpoints = append(endpoints, map[string]any{"kind": "tailscale", "host": linkTailnetHost, "port": 443, "secure": true})
	}
	_ = json.NewEncoder(w).Encode(map[string]any{
		"enabled": f.enabled, "loopbackOnly": f.loopbackOnly, "noPublicTunnel": f.noPublicTunnel, "useTailscale": f.useTailscale, "accountLinked": f.linked, "accountOwner": f.accountOwner, "hostId": "h_vm", "password": "pairing-secret",
		"tunnel":    map[string]bool{"supported": true, "running": f.tunnel, "fixed": f.fixed},
		"endpoints": endpoints,
	})
}

func (f *linkFixture) cloud(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer access-1" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /api/cloud/v1/me/hosts":
		_, _ = io.WriteString(w, `{"hosts":`+f.listed+`,"fixedAddresses":`+map[bool]string{true: "true", false: "false"}[f.fixedAddresses]+`,"hostKeys":true}`)
	case "PUT /api/cloud/v1/me/hosts/h_vm":
		var registration map[string]string
		_ = json.NewDecoder(r.Body).Decode(&registration)
		f.registrations = append(f.registrations, registration)
		if status, code, ok := strings.Cut(f.refuseWithoutURL, " "); ok && registration["url"] == "" {
			n, _ := strconv.Atoi(status)
			w.WriteHeader(n)
			_, _ = io.WriteString(w, `{"code":"`+code+`"}`)
			return
		}
		// Listed without an address, the machine's connector gets its fixed one.
		f.fixed = registration["url"] == "" && !f.connectorStuck
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func (f *linkFixture) workos(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	switch r.URL.Path {
	case "/user_management/authorize/device":
		_, _ = io.WriteString(w, `{"device_code":"dev-1","user_code":"ABCD-EFGH","verification_uri_complete":"https://auth.example/device?user_code=ABCD-EFGH","expires_in":60,"interval":1}`)
	case "/user_management/authenticate":
		_ = r.ParseForm()
		if r.Form.Get("grant_type") == "refresh_token" {
			if r.Form.Get("client_id") != defaultWorkOSClientID || r.Form.Get("refresh_token") != f.refresh {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
				return
			}
			f.refreshes++
			f.refresh = "refresh-" + strconv.Itoa(f.refreshes+1)
			_, _ = io.WriteString(w, `{"access_token":"access-1","refresh_token":"`+f.refresh+`","user":{"id":"user_1","email":"me@example.com"}}`)
			return
		}
		if r.Form.Get("device_code") != "dev-1" || r.Form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:device_code" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
			return
		}
		answer := f.polls[0]
		if len(f.polls) > 1 {
			f.polls = f.polls[1:]
		}
		if answer != "ok" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"`+answer+`"}`)
			return
		}
		f.refresh = "refresh-1"
		_, _ = io.WriteString(w, `{"access_token":"access-1","refresh_token":"refresh-1","user":{"id":"user_1","email":"me@example.com"}}`)
	}
}

// fakeClock advances only when the command sleeps, so waits and expiry
// run instantly.
type fakeClock struct{ now time.Time }

func (c *fakeClock) deps() Deps {
	c.now = time.Unix(1_000_000, 0)
	return Deps{Now: func() time.Time { return c.now }, Sleep: func(d time.Duration) { c.now = c.now.Add(d) }}
}

func wantOutput(t *testing.T, out string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(out, part) {
			t.Fatalf("output %q missing %q", out, part)
		}
	}
}

func TestRemoteOnSignsInAndListsTheMachineInTheAccount(t *testing.T) {
	f := &linkFixture{enabled: true, loopbackOnly: true, tunnel: true, fixedAddresses: true, polls: []string{"authorization_pending", "ok"}}
	out, err := f.remoteOn(t, "--label", "build-vm")
	if err != nil {
		t.Fatal(err)
	}
	if len(f.registrations) != 1 {
		t.Fatalf("registrations = %v, want one", f.registrations)
	}
	want := map[string]string{"label": "build-vm", "token": linkTestToken, "hostKey": linkTestHostKey}
	got := f.registrations[0]
	if len(got) != len(want) || got["label"] != want["label"] || got["token"] != want["token"] || got["hostKey"] != want["hostKey"] {
		t.Fatalf("registration = %v, want %v (no url: AO Cloud gives the fixed address)", got, want)
	}
	wantOutput(t, out, "user_code=ABCD-EFGH", `Linked "build-vm" to me@example.com`, "Address: https://"+linkFixedHost, "Pairing code: Code1234")
	login, err := readCLILogin()
	if err != nil || login == nil || login.RefreshToken != "refresh-1" || login.Email != "me@example.com" || login.CloudURL != f.cloudURL || login.ClientID != defaultWorkOSClientID {
		t.Fatalf("saved sign-in = %+v, %v", login, err)
	}
}

// AO Cloud answers 409, 429 or 502 when it cannot make the fixed address; a
// registration with url still lists the machine (#7294, #7976).
func TestRemoteOnUsesTheQuickTunnelWhenAOCloudCannotMakeTheFixedAddress(t *testing.T) {
	for _, refusal := range []string{"409 fixed_address_limit_reached", "429 tunnel_rate_limited", "502 tunnel_unavailable"} {
		t.Run(refusal, func(t *testing.T) {
			f := &linkFixture{enabled: true, loopbackOnly: true, tunnel: true, fixedAddresses: true, refuseWithoutURL: refusal}
			out, err := f.remoteOn(t, "--label", "build-vm")
			if err != nil {
				t.Fatal(err)
			}
			if len(f.registrations) != 2 || f.registrations[1]["url"] != "https://"+linkQuickHost {
				t.Fatalf("registrations = %v, want a retry at the quick tunnel", f.registrations)
			}
			// The address the machine is listed at, not a wait for a fixed one that never comes.
			wantOutput(t, out, `Linked "build-vm"`, "Address: https://"+linkQuickHost)
			if strings.Contains(out, "not ready") {
				t.Fatalf("output %q waited for a fixed address", out)
			}
		})
	}
}

func TestRemoteOnListsATailscaleMachineAtItsTailnetAddress(t *testing.T) {
	f := &linkFixture{enabled: true, noPublicTunnel: true, useTailscale: true, fixedAddresses: true}
	out, err := f.remoteOn(t, "--label", "build-vm")
	if err != nil {
		t.Fatal(err)
	}
	if f.tunnel || len(f.registrations) != 1 || f.registrations[0]["url"] != "https://"+linkTailnetHost {
		t.Fatalf("tunnel = %v, registrations = %v; want one listing at the tailnet address and no tunnel", f.tunnel, f.registrations)
	}
	if strings.Contains(out, "not ready") {
		t.Fatalf("output %q waited for a tunnel address", out)
	}
}

func TestLoginForAccountKeepsOnlyThatAccountsSignIn(t *testing.T) {
	for account, want := range map[string]string{"user_1": `{"event":"done"}`, "user_2": `{"event":"failed","reason":"wrong_account"}`} {
		f := &linkFixture{polls: []string{"authorization_pending", "ok"}}
		f.start(t)
		out, err := f.exec(t, "login", "--events", "--for-account", account)
		if (err == nil) != (account == "user_1") {
			t.Fatalf("%s: err = %v", account, err)
		}
		if lines := strings.Split(strings.TrimSpace(out), "\n"); len(lines) != 2 || lines[1] != want ||
			lines[0] != `{"event":"link","link":"https://auth.example/device?user_code=ABCD-EFGH","code":"ABCD-EFGH","expiresInSeconds":60}` {
			t.Fatalf("%s: output = %q", account, out)
		}
		if login, err := readCLILogin(); err != nil || (login != nil) != (account == "user_1") {
			t.Fatalf("%s: saved %+v, %v", account, login, err)
		}
	}
}

func TestLoginForAccountNeverReplacesAnotherAccountsSignIn(t *testing.T) {
	f := &linkFixture{polls: []string{"ok"}}
	f.start(t)
	if err := writeCLILogin(&cliLogin{UserID: "user_2", RefreshToken: "theirs"}); err != nil {
		t.Fatal(err)
	}
	if out, err := f.exec(t, "login", "--events", "--for-account", "user_1"); err == nil || !strings.Contains(out, `"reason":"failed"`) {
		t.Fatalf("output = %q, err = %v", out, err)
	}
	if login, err := readCLILogin(); err != nil || login == nil || login.UserID != "user_2" || login.RefreshToken != "theirs" {
		t.Fatalf("saved %+v, %v", login, err)
	}
}

func TestLoginOnlySignsIn(t *testing.T) {
	for name, tc := range map[string]struct {
		f      *linkFixture
		remote bool
	}{
		"not shared": {&linkFixture{}, true},
		"LAN only":   {&linkFixture{enabled: true, noPublicTunnel: true}, true},
		"linked":     {&linkFixture{enabled: true, loopbackOnly: true, tunnel: true, linked: true}, false},
		"no app":     {&linkFixture{noDaemon: true}, false},
	} {
		t.Run(name, func(t *testing.T) {
			f := tc.f
			tunnel := f.tunnel
			out, err := f.run(t)
			if err != nil {
				t.Fatal(err)
			}
			if len(f.registrations) != 0 || f.tunnel != tunnel {
				t.Fatalf("registrations = %v, tunnel = %v; login must not share the machine", f.registrations, f.tunnel)
			}
			wantOutput(t, out, "Signed in as me@example.com", "Run `ao hosts` to list your machines.")
			if strings.Contains(out, "ao remote on") != tc.remote {
				t.Fatalf("output %q: want the `ao remote on` hint = %v", out, tc.remote)
			}
			if login, err := readCLILogin(); err != nil || login == nil || login.CloudURL != f.cloudURL {
				t.Fatalf("sign-in not saved: %+v, %v", login, err)
			}
		})
	}
}

func TestLoginWhenTheDaemonDoesNotAnswer(t *testing.T) {
	for name, alive := range map[string]bool{"stale run file": false, "daemon not answering": true} {
		t.Run(name, func(t *testing.T) {
			f := &linkFixture{noDaemon: true}
			f.start(t)
			gone := httptest.NewServer(http.NotFoundHandler())
			gone.Close()
			writeRunFileFor(t, testConfig{runFile: os.Getenv("AO_RUN_FILE")}, gone)
			deps := (&fakeClock{}).deps()
			deps.ProcessAlive = func(int) bool { return alive }
			_, _, err := executeCLI(t, deps, "login", "--no-qr")
			login, _ := readCLILogin()
			if alive != (err != nil) || alive != (login == nil) || errors.Is(err, errDaemonNotRunning) {
				t.Fatalf("err = %v, signed in = %v; want a sign-in only when the run file is stale", err, login != nil)
			}
		})
	}
}

func TestRemoteOnKeepsTheNameTheAccountHasForTheMachine(t *testing.T) {
	f := &linkFixture{enabled: true, loopbackOnly: true, tunnel: true, fixedAddresses: true,
		listed: `[{"hostId":"h_vm","label":"Desk name","token":"` + linkTestToken + `"}]`}
	out, err := f.remoteOn(t)
	if err != nil {
		t.Fatal(err)
	}
	if len(f.registrations) != 1 || f.registrations[0]["label"] != "Desk name" {
		t.Fatalf("registrations = %v, want the account's name kept", f.registrations)
	}
	wantOutput(t, out, "already linked to me@example.com")

	f = &linkFixture{enabled: true, loopbackOnly: true, tunnel: true, fixedAddresses: true,
		listed: `[{"hostId":"h_vm","label":"Desk name","token":"` + linkTestToken + `"}]`}
	out, err = f.remoteOn(t, "--label", "build-vm")
	if err != nil {
		t.Fatal(err)
	}
	if f.registrations[0]["label"] != "build-vm" {
		t.Fatalf("registrations = %v, want --label to rename it", f.registrations)
	}
	wantOutput(t, out, `Linked "build-vm"`)
}

func TestLoginStopsWhenTheSignInIsNotFinished(t *testing.T) {
	for _, tc := range []struct {
		name  string
		polls []string
		want  string
	}{
		{"declined", []string{"authorization_pending", "access_denied"}, "declined"},
		{"expired by WorkOS", []string{"expired_token"}, "expired"},
		{"never approved", []string{"authorization_pending"}, "expired"},
		{"slowed down, never approved", []string{"slow_down", "authorization_pending"}, "expired"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &linkFixture{fixedAddresses: true, polls: tc.polls}
			_, err := f.run(t)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
			if len(f.registrations) != 0 {
				t.Fatalf("registrations = %v, want none", f.registrations)
			}
			if login, err := readCLILogin(); err != nil || login != nil {
				t.Fatalf("saved a sign-in that did not finish: %+v %v", login, err)
			}
		})
	}
}

func TestRemoteOnSaysWhenTheFixedAddressIsNotReadyYet(t *testing.T) {
	f := &linkFixture{enabled: true, loopbackOnly: true, tunnel: true, fixedAddresses: true, connectorStuck: true}
	out, err := f.remoteOn(t, "--label", "build-vm")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, `Linked "build-vm"`, "fixed address is not ready yet", "Address: https://"+linkQuickHost, "Quick tunnel")
}

func TestHostsListsTheAccountsMachinesAndKeepsTheRotatedSignIn(t *testing.T) {
	online := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"hostId":"h_b","apiVersion":1}`)
	}))
	t.Cleanup(online.Close)
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	f := &linkFixture{listed: `[{"hostId":"h_vm","label":"Desk","url":"` + gone.URL + `","token":"t1"},{"hostId":"h_b","label":"build","url":"` + online.URL + `","token":"t2"},{"hostId":"h_c","label":"new","token":"t3"}]`}
	f.start(t)
	f.signIn(t)
	out, err := f.exec(t, "hosts")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "NAME", "STATUS", online.URL)
	for host, status := range map[string]string{"Desk (this machine)": "offline", "h_b": "online", "h_c": "offline"} {
		row := ""
		for _, line := range strings.Split(out, "\n") {
			if strings.Contains(line, host) {
				row = line
			}
		}
		if !strings.Contains(row, status) {
			t.Fatalf("row for %s = %q, want %s", host, row, status)
		}
	}
	login, err := readCLILogin()
	if err != nil || login.RefreshToken != "refresh-2" || len(login.Hosts) != 3 {
		t.Fatalf("saved sign-in = %+v, %v; want the rotated token and both machines", login, err)
	}
	if _, err := f.exec(t, "hosts"); err != nil {
		t.Fatalf("second run with the rotated token: %v", err)
	}
}

func TestHostsSaysWhenNotSignedInOrTheSignInExpired(t *testing.T) {
	f := &linkFixture{}
	f.start(t)
	if _, err := f.exec(t, "hosts"); !errors.Is(err, errNotSignedIn) {
		t.Fatalf("err = %v, want %v", err, errNotSignedIn)
	}
	f.signIn(t)
	f.refresh = "revoked"
	if _, err := f.exec(t, "hosts"); !errors.Is(err, errSignInExpired) {
		t.Fatalf("err = %v, want %v", err, errSignInExpired)
	}
	if login, err := readCLILogin(); err != nil || login.RefreshToken != "" || login.UserID == "" {
		t.Fatalf("saved sign-in = %+v, %v; want the account without its token", login, err)
	}
}

func TestRemoteOnAddsThisMachineToTheAccount(t *testing.T) {
	f := &linkFixture{fixedAddresses: true}
	f.start(t)
	f.signIn(t)
	out, err := f.exec(t, "remote", "on", "--no-qr")
	if err != nil {
		t.Fatal(err)
	}
	if len(f.registrations) != 1 || strings.Contains(out, "user_code") {
		t.Fatalf("registrations = %v, output %q; want this machine added with the saved sign-in", f.registrations, out)
	}
	wantOutput(t, out, "Linked ", "Pairing code: Code1234")
	out, err = f.exec(t, "remote", "off")
	if err != nil || f.enabled {
		t.Fatalf("remote off: %v, enabled = %v", err, f.enabled)
	}
	wantOutput(t, out, "Remote access is off.", "You are still signed in.")

	f = &linkFixture{fixedAddresses: true}
	out, err = f.remoteOn(t)
	if err != nil || len(f.registrations) != 1 {
		t.Fatalf("signed out: registrations = %v, %v", f.registrations, err)
	}
	wantOutput(t, out, "user_code=ABCD-EFGH", "Linked ")

	for name, tc := range map[string]struct {
		f    *linkFixture
		args []string
	}{
		"--lan-only":     {&linkFixture{}, []string{"--lan-only"}},
		"already linked": {&linkFixture{enabled: true, loopbackOnly: true, tunnel: true, linked: true}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			out, err := tc.f.remoteOn(t, tc.args...)
			if err != nil {
				t.Fatal(err)
			}
			if len(tc.f.registrations) != 0 || strings.Contains(out, "user_code") {
				t.Fatalf("registrations = %v, output %q; want no sign-in", tc.f.registrations, out)
			}
			wantOutput(t, out, "Remote access is on.")
		})
	}
}

func TestRemoteDevicesRevokeAllLinksThisMachineAgain(t *testing.T) {
	f := &linkFixture{enabled: true, loopbackOnly: true, tunnel: true, linked: true, fixedAddresses: true,
		listed: `[{"hostId":"h_vm","label":"Desk","token":"old-token"}]`}
	f.start(t)
	f.signIn(t)
	out, err := f.exec(t, "remote", "devices", "revoke", "--all")
	if err != nil {
		t.Fatal(err)
	}
	if len(f.registrations) != 1 || !f.linked {
		t.Fatalf("registrations = %v, linked = %v; want this machine linked again", f.registrations, f.linked)
	}
	wantOutput(t, out, "Revoked every device. Pair again", `Linked "Desk"`)

	f = &linkFixture{enabled: true, loopbackOnly: true, tunnel: true, linked: true}
	f.start(t)
	out, err = f.exec(t, "remote", "devices", "revoke", "--all")
	if err != nil {
		t.Fatal(err)
	}
	if len(f.registrations) != 0 || f.linked {
		t.Fatalf("registrations = %v, linked = %v without a sign-in", f.registrations, f.linked)
	}
	wantOutput(t, out, "unlinked the account")
}

type hostCall struct{ auth, expectedHost, caller, body string }

func remoteDaemon(t *testing.T, token string, calls *[]hostCall) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method+" "+r.URL.Path == "GET /api/v1/identity" {
			_, _ = io.WriteString(w, `{"hostId":"h_b","apiVersion":1}`)
			return
		}
		body, _ := io.ReadAll(r.Body)
		*calls = append(*calls, hostCall{r.Header.Get("Authorization"), r.Header.Get("X-AO-Expected-Host-ID"), r.Header.Get(caller.Header), string(body)})
		switch {
		case r.Header.Get("X-AO-Expected-Host-ID") != "h_b":
			w.WriteHeader(http.StatusMisdirectedRequest)
		case r.Header.Get("Authorization") != "Bearer "+token:
			w.WriteHeader(http.StatusUnauthorized)
		case r.Method+" "+r.URL.Path == "GET /api/v1/projects":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"projects":[{"id":"remote-demo","name":"Remote","sessionPrefix":"rd"}]}`)
		case r.Method+" "+r.URL.Path == "GET /api/v1/projects/remote-demo":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"project":{"id":"remote-demo","name":"Remote","sessionPrefix":"rd"}}`)
		case r.Method+" "+r.URL.Path == "POST /api/v1/sessions":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"session":{"id":"rd-2","displayName":"w","status":"working","provisionState":"ready"}}`)
		case r.Method+" "+r.URL.Path == "POST /api/v1/sessions/rd-1/send":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{}`)
		case r.Method+" "+r.URL.Path == "GET /api/v1/access/actions/chat.approval.resolve":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"action":{"id":"chat.approval.resolve","level":"operate","method":"POST","allowed":true,`+
				`"path":"/api/v1/sessions/{sessionId}/conversation/approvals/{requestId}/resolve",`+
				`"parameters":[{"name":"sessionId","in":"path"},{"name":"requestId","in":"path"}],"body":{"type":"object"}}}`)
		case r.Method+" "+r.URL.Path == "POST /api/v1/sessions/rd-1/conversation/approvals/req-1/resolve":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"resolved":true}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestHostFlagRunsCatalogActionsOnTheAccountsMachine(t *testing.T) {
	var calls []hostCall
	remote := remoteDaemon(t, "tok-b", &calls)
	f := &linkFixture{listed: `[{"hostId":"h_b","label":"box","url":"` + remote.URL + `","token":"tok-b"}]`}
	f.start(t)
	f.signIn(t, accountHost{HostID: "h_b", Label: "box", URL: remote.URL, Token: "tok-b"})
	out, err := f.exec(t, "call", "chat.approval.resolve", "--host", "box", "--input", `{"sessionId":"rd-1","requestId":"req-1","decisionId":"d1"}`)
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, `"resolved":true`)
	last := calls[len(calls)-1]
	if last.auth != "Bearer tok-b" || last.expectedHost != "h_b" || !strings.Contains(last.body, `"decisionId":"d1"`) {
		t.Fatalf("remote call = %+v, want the account token, the expected host and the decision", last)
	}
}

func TestHostFlagRunsTheCommandOnTheAccountsMachine(t *testing.T) {
	var calls []hostCall
	remote := remoteDaemon(t, "tok-new", &calls)
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Errorf("the account token went to another machine: %s %s", r.Method, r.URL.Path)
		}
		_, _ = io.WriteString(w, `{"hostId":"h_other","apiVersion":1}`)
	}))
	t.Cleanup(other.Close)
	gone := httptest.NewServer(http.NotFoundHandler())
	gone.Close()
	for name, saved := range map[string]accountHost{
		"saved entry is current":  {URL: remote.URL, Token: "tok-new"},
		"token rotated":           {URL: remote.URL, Token: "tok-old"},
		"another machine answers": {URL: other.URL, Token: "tok-new"},
		"address stopped working": {URL: gone.URL, Token: "tok-new"},
	} {
		t.Run(name, func(t *testing.T) {
			calls = nil
			f := &linkFixture{listed: `[{"hostId":"h_b","label":"Build Box","url":"` + remote.URL + `","token":"tok-new"}]`}
			f.start(t)
			saved.HostID, saved.Label = "h_b", "Build Box"
			f.signIn(t, saved)
			t.Setenv("AO_SESSION_ID", "agent-1")
			t.Setenv(caller.ShellTerminalEnv, "")
			out, err := f.exec(t, "project", "ls", "--host", "build box")
			if err != nil {
				t.Fatal(err)
			}
			wantOutput(t, out, "remote-demo")
			last := calls[len(calls)-1]
			if last != (hostCall{auth: "Bearer tok-new", expectedHost: "h_b"}) {
				t.Fatalf("remote call = %+v, want the account token, the expected host, and no caller session", last)
			}
		})
	}
}

func TestHostFlagStaysOnTheMachineTheNameFirstMatched(t *testing.T) {
	var calls []hostCall
	other := remoteDaemon(t, "tok-b", &calls)
	moved := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusMisdirectedRequest) }))
	t.Cleanup(moved.Close)
	f := &linkFixture{listed: `[{"hostId":"h_b","label":"build","url":"` + other.URL + `","token":"tok-b"}]`}
	f.start(t)
	f.signIn(t, accountHost{HostID: "h_a", Label: "build", URL: moved.URL, Token: "tok-a"})
	if _, err := f.exec(t, "project", "ls", "--host", "build"); err == nil || len(calls) != 0 {
		t.Fatalf("err = %v, calls to the other machine = %d; want an error and none", err, len(calls))
	}
}

func TestHostFlagDoesNotResendAWriteThatMayHaveArrived(t *testing.T) {
	var posts atomic.Int32
	dropAfterReading := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			_, _ = io.WriteString(w, `{"hostId":"h_b","apiVersion":1}`)
			return
		}
		posts.Add(1)
		conn, _, _ := w.(http.Hijacker).Hijack()
		_ = conn.Close()
	})
	saved, listed := httptest.NewServer(dropAfterReading), httptest.NewServer(dropAfterReading)
	t.Cleanup(saved.Close)
	t.Cleanup(listed.Close)
	f := &linkFixture{listed: `[{"hostId":"h_b","label":"box","url":"` + listed.URL + `","token":"tok"}]`}
	f.start(t)
	f.signIn(t, accountHost{HostID: "h_b", Label: "box", URL: saved.URL, Token: "tok"})
	clearCallerEnv(t)
	if _, err := f.exec(t, "send", "--session", "rd-1", "--message", "hi", "--host", "box"); err == nil || posts.Load() != 1 {
		t.Fatalf("err = %v, sends = %d; want an error and exactly one send", err, posts.Load())
	}
}

func TestHostFlagMustNameAMachine(t *testing.T) {
	f := &linkFixture{}
	f.start(t)
	f.signIn(t)
	if _, err := f.exec(t, "project", "ls", "--host", " "); err == nil || !strings.Contains(err.Error(), "--host is empty") {
		t.Fatalf("err = %v, want the empty --host usage error", err)
	}
}

func TestHostFlagIsRefusedWithAnAgentToken(t *testing.T) {
	var calls []hostCall
	remote := remoteDaemon(t, "tok-b", &calls)
	f := &linkFixture{listed: `[{"hostId":"h_b","label":"box","url":"` + remote.URL + `","token":"tok-b"}]`}
	f.start(t)
	f.signIn(t, accountHost{HostID: "h_b", Label: "box", URL: remote.URL, Token: "tok-b"})
	clearCallerEnv(t)
	t.Setenv(agentTokenEnv, "aoa_agent")
	for _, args := range [][]string{
		{"project", "ls", "--host", "box"},
		{"task", "start", "fix calc", "--project", "remote-demo", "--host", "box", "--dry-run"},
		{"spawn", "--name", "w", "--project", "remote-demo", "--host", "box", "--skip-agent-check"},
	} {
		_, err := f.exec(t, args...)
		if ExitCode(err) != exitRefused || !strings.Contains(err.Error(), agentTokenEnv) {
			t.Fatalf("%v: err = %v (exit %d), want exit %d naming %s", args, err, ExitCode(err), exitRefused, agentTokenEnv)
		}
	}
	if len(calls) != 0 {
		t.Fatalf("%d calls reached the account's machine with an agent token set: %+v", len(calls), calls)
	}
}

func TestHostFlagSpawnsOnTheAccountsMachine(t *testing.T) {
	var calls []hostCall
	remote := remoteDaemon(t, "tok-b", &calls)
	f := &linkFixture{listed: `[{"hostId":"h_b","label":"box","url":"` + remote.URL + `","token":"tok-b"}]`}
	f.start(t)
	f.signIn(t, accountHost{HostID: "h_b", Label: "box", URL: remote.URL, Token: "tok-b"})
	clearCallerEnv(t)
	if _, err := f.exec(t, "spawn", "--name", "w", "--project", "remote-demo", "--claim-pr", "1", "--review", "--host", "box"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "--host doesn't take --review") {
		t.Fatalf("review: err = %v, want the usage error", err)
	}
	if len(calls) != 0 {
		t.Fatalf("a refused review spawn reached the machine: %+v", calls)
	}
	if _, err := f.exec(t, "spawn", "--name", "w", "--prompt", "fix it", "--host", "box", "--skip-agent-check"); ExitCode(err) != 2 || !strings.Contains(err.Error(), "--host needs --project") {
		t.Fatalf("no project: err = %v, want the usage error", err)
	}
	if len(calls) != 0 {
		t.Fatalf("a spawn without a project reached the machine: %+v", calls)
	}
	out, err := f.exec(t, "spawn", "--name", "w", "--project", "remote-demo", "--prompt", "fix it", "--host", "box", "--skip-agent-check")
	if err != nil || !strings.Contains(out, "spawned session rd-2") {
		t.Fatalf("out = %q, err = %v", out, err)
	}
	if len(calls) != 2 || !strings.Contains(calls[1].body, `"projectId":"remote-demo"`) || !strings.Contains(calls[1].body, `"prompt":"fix it"`) {
		t.Fatalf("calls = %+v, want the project read and the spawn on the machine", calls)
	}
}

func TestHostFlagKeepsFollowUpHintsOnThatMachine(t *testing.T) {
	got := (&commandContext{host: "build", hostID: "h_b"}).onHost("run `ao task start s-1` then `ao send --session s-1`; pick one from `ao agent ls`; check `ao doctor`")
	if want := "run `ao task start s-1 --host h_b` then `ao send --session s-1 --host h_b`; pick one from `ao agent ls --host h_b`; check `ao doctor` on that machine"; got != want {
		t.Fatalf("hint = %q, want %q", got, want)
	}
}

func TestHostFlagChecksTheMachineBeforeEveryCall(t *testing.T) {
	var answeredBy atomic.Value
	answeredBy.Store("h_b")
	var leaked atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/identity" {
			_, _ = io.WriteString(w, `{"hostId":"`+answeredBy.Load().(string)+`","apiVersion":1}`)
			return
		}
		if answeredBy.Load() != "h_b" {
			leaked.Add(1)
		}
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(srv.Close)
	c := &commandContext{deps: Deps{}.withDefaults()}
	host := accountHost{HostID: "h_b", Label: "box", URL: srv.URL, Token: "tok"}
	resp, err := c.callHost(context.Background(), host, http.MethodGet, "/api/v1/projects", nil, nil, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	answeredBy.Store("h_other")
	if _, err := c.callHost(context.Background(), host, http.MethodGet, "/api/v1/projects", nil, nil, time.Second); err == nil || leaked.Load() != 0 {
		t.Fatalf("err = %v, calls after the address moved = %d; want an error and none", err, leaked.Load())
	}
}

func TestHostFlagMatchesOnlyThePinnedMachineAfterward(t *testing.T) {
	var calls []hostCall
	b := remoteDaemon(t, "tok-b", &calls)
	named := accountHost{HostID: "h_b", Label: "h_a", URL: b.URL, Token: "tok-b"}
	f := &linkFixture{listed: `[{"hostId":"h_b","label":"h_a","url":"` + b.URL + `","token":"tok-b"}]`}
	f.start(t)
	f.signIn(t, named)
	if host, err := (&commandContext{host: "build", hostID: "h_a"}).resolveHost(context.Background(), false); err == nil {
		t.Fatalf("resolved %s by its label, want only the pinned h_a", host.HostID)
	}
}

func TestConcurrentCommandsDoNotSpendTheSameRefreshToken(t *testing.T) {
	f := &linkFixture{}
	f.start(t)
	f.signIn(t)
	errs := make(chan error, 4)
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			_, err := (&commandContext{}).refreshAccountHosts(context.Background())
			errs <- err
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if login, err := readCLILogin(); err != nil || login.RefreshToken != f.refresh {
		t.Fatalf("saved sign-in = %+v, %v; want the last rotated token %s", login, err, f.refresh)
	}
}

func TestHostFlagTaskStartJSONReportsAFailedSignIn(t *testing.T) {
	f := &linkFixture{}
	f.start(t)
	clearCallerEnv(t)
	out, err := f.exec(t, "task", "start", "brief", "--project", "demo", "--host", "build", "--json")
	var res taskResult
	if err == nil || json.Unmarshal([]byte(out), &res) != nil || res.Status != taskStatusFailed || !strings.Contains(res.Reason, "not signed in") {
		t.Fatalf("out = %q, err = %v; want a failed task JSON naming the missing sign-in", out, err)
	}
}

func TestSavingHostsDoesNotUndoALogoutOrAnotherLogin(t *testing.T) {
	f := &linkFixture{}
	f.start(t)
	f.signIn(t)
	started, err := readCLILogin()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.exec(t, "logout"); err != nil {
		t.Fatal(err)
	}
	addHosts := func(l *cliLogin) { l.Hosts = []accountHost{{HostID: "h_b"}} }
	if _, err := updateCLILogin(context.Background(), started, addHosts); !errors.Is(err, errNotSignedIn) {
		t.Fatalf("err = %v, want %v", err, errNotSignedIn)
	}
	if login, _ := readCLILogin(); login != nil {
		t.Fatalf("logout undone: %+v", login)
	}
	f.signIn(t)
	other := *started
	other.UserID = "user_2"
	if _, err := updateCLILogin(context.Background(), &other, addHosts); err == nil {
		t.Fatal("saved over another account's sign-in")
	}
	if login, _ := readCLILogin(); login == nil || len(login.Hosts) != 0 {
		t.Fatalf("sign-in = %+v, want it unchanged", login)
	}
}

func TestHostFlagSendNamesWhoSentIt(t *testing.T) {
	var calls []hostCall
	remote := remoteDaemon(t, "tok", &calls)
	f := &linkFixture{}
	f.start(t)
	f.signIn(t, accountHost{HostID: "h_b", Label: "box", URL: remote.URL, Token: "tok"}, accountHost{HostID: "h_vm", Label: "laptop"})
	clearCallerEnv(t)
	t.Setenv("AO_PROJECT_ID", "proj-a")
	for _, tc := range []struct{ env, value, want string }{
		{"AO_SESSION_ID", "agent-1", `{"userAuthored":true,"senderName":"agent-1 on laptop","senderHost":{"hostId":"h_vm","sessionId":"agent-1","projectId":"proj-a"},"message":"[via agent-1 on laptop] hi"}`},
		{"CLAUDECODE", "1", `{"userAuthored":true,"senderName":"claude-code on laptop","message":"[via claude-code on laptop] hi"}`},
		{"", "", `{"userAuthored":true,"senderName":"ao send on laptop","message":"[via ao send on laptop] hi"}`},
	} {
		t.Setenv("AO_SESSION_ID", "")
		t.Setenv("CLAUDECODE", "")
		if tc.env != "" {
			t.Setenv(tc.env, tc.value)
		}
		if _, err := f.exec(t, "send", "--session", "rd-1", "--message", "hi", "--host", "box"); err != nil {
			t.Fatal(err)
		}
		if body := strings.TrimSpace(calls[len(calls)-1].body); body != tc.want {
			t.Fatalf("%s: remote send body = %s, want %s", tc.env, body, tc.want)
		}
	}
}

func TestHostFlagNamesOneMachine(t *testing.T) {
	offline := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(530) }))
	t.Cleanup(offline.Close)
	for _, tc := range []struct {
		name, listed, host, want string
	}{
		{"two with the name", `[{"hostId":"h_1","label":"box","url":"https://a"},{"hostId":"h_2","label":"Box","url":"https://b"}]`, "box", "pass its ID"},
		{"no such machine", `[{"hostId":"h_1","label":"box","url":"https://a"}]`, "desk", `no machine named "desk"`},
		{"no address yet", `[{"hostId":"h_1","label":"box"}]`, "box", "box has no address yet"},
		{"machine offline", `[{"hostId":"h_1","label":"box","url":"` + offline.URL + `"}]`, "box", "box is offline"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &linkFixture{listed: tc.listed}
			f.start(t)
			f.signIn(t)
			_, err := f.exec(t, "project", "ls", "--host", tc.host)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
		})
	}
	f := &linkFixture{}
	f.start(t)
	if _, err := f.exec(t, "project", "ls", "--host", "box"); !errors.Is(err, errNotSignedIn) {
		t.Fatalf("err = %v, want %v", err, errNotSignedIn)
	}
}

func TestLogoutForgetsTheSignIn(t *testing.T) {
	f := &linkFixture{}
	f.start(t)
	f.signIn(t)
	for range 2 {
		out, err := f.exec(t, "logout")
		if err != nil {
			t.Fatal(err)
		}
		wantOutput(t, out, "Signed out.")
	}
	if login, err := readCLILogin(); err != nil || login != nil {
		t.Fatalf("sign-in still saved: %+v %v", login, err)
	}
	path, err := cliLoginPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := f.exec(t, "logout")
	if err != nil {
		t.Fatal(err)
	}
	wantOutput(t, out, "could not be read, so this machine was not unlinked")
}

func TestLogoutUnlinksTheMachine(t *testing.T) {
	for _, tc := range []struct {
		name         string
		fixture      *linkFixture
		linked, fail bool
		want         string
	}{
		{name: "app account unknown", fixture: &linkFixture{accountOwner: "user_1"}, want: "sign out there too"},
		{name: "linked before owners were saved", fixture: &linkFixture{}, want: "can no longer open this machine"},
		{name: "linked to another account", fixture: &linkFixture{accountOwner: "user_2"}, linked: true, want: "Signed out."},
		{name: "app signed in to this account", fixture: &linkFixture{accountOwner: "user_1", appAccount: "user_1"}, linked: true, want: "app on it is still signed in"},
		{name: "app signed in to another account", fixture: &linkFixture{accountOwner: "user_1", appAccount: "user_2"}, want: "can no longer open this machine"},
		{name: "daemon stopped", fixture: &linkFixture{noDaemon: true}, linked: true, want: "was not unlinked"},
		{name: "unlinking fails", fixture: &linkFixture{unlinkFails: true}, linked: true, fail: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := tc.fixture
			f.linked = true
			f.start(t)
			f.signIn(t)
			out, err := f.exec(t, "logout")
			login, readErr := readCLILogin()
			if readErr != nil || (err != nil) != tc.fail || (login != nil) != tc.fail || f.linked != tc.linked {
				t.Fatalf("out = %q, err = %v, sign-in = %+v (%v), linked = %v; want fail %v, linked %v", out, err, login, readErr, f.linked, tc.fail, tc.linked)
			}
			if !tc.fail {
				wantOutput(t, out, tc.want)
			}
		})
	}
}
