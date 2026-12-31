package controllers

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mobilebridge"
)

type tailscaleLab struct {
	mu      sync.Mutex
	bridge  *BridgeService
	tunnel  *fakeTunnel
	applied []int
	cleared int
	probes  []string
	probe   error
}

func newTailscaleLab(t *testing.T) *tailscaleLab {
	t.Helper()
	lab := &tailscaleLab{tunnel: &fakeTunnel{}}
	lab.bridge = &BridgeService{
		LAN:                &fakeLAN{},
		ConfigPath:         filepath.Join(t.TempDir(), "mobile", "config.json"),
		DefaultPort:        3011,
		Tunnel:             lab.tunnel,
		PickLANHosts:       func() []string { return []string{"192.0.2.1"} },
		PickTailscaleHosts: func() []string { return nil },
		QueryTS:            func() mobilebridge.TailscaleInfo { return tsUp },
		ServeTarget:        func() int { return 3011 },
		ApplyServe:         func(port int) error { lab.applied = append(lab.applied, port); return nil },
		ClearServe:         func() error { lab.cleared++; return nil },
		ProbeTailscale: func(link string) error {
			lab.mu.Lock()
			defer lab.mu.Unlock()
			lab.probes = append(lab.probes, link)
			return lab.probe
		},
	}
	return lab
}

func (lab *tailscaleLab) setProbe(err error) {
	lab.mu.Lock()
	defer lab.mu.Unlock()
	lab.probe = err
}

func (lab *tailscaleLab) advertisesTailnet() bool {
	for _, e := range lab.bridge.AdvertisedEndpoints() {
		if e.Kind == mobilebridge.KindTailscale && e.Secure {
			return true
		}
	}
	return false
}

func waitForReason(t *testing.T, b *BridgeService, want string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for b.Status().SecurePairing.Reason != want {
		if time.Now().After(deadline) {
			t.Fatalf("securePairing.reason = %q, want %q", b.Status().SecurePairing.Reason, want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (lab *tailscaleLab) state(t *testing.T) mobilebridge.State {
	t.Helper()
	st, err := mobilebridge.Load(lab.bridge.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func failureReason(t *testing.T, err error) string {
	t.Helper()
	var failure *TailscaleFailure
	if !errors.As(err, &failure) {
		t.Fatalf("err = %v, want a TailscaleFailure", err)
	}
	return failure.Reason
}

func TestUseTailscaleReportsTheFirstMissingPrerequisite(t *testing.T) {
	for _, tc := range []struct {
		info mobilebridge.TailscaleInfo
		want string
	}{
		{mobilebridge.TailscaleInfo{}, "not_installed"},
		{mobilebridge.TailscaleInfo{Problem: "not_running"}, "not_running"},
		{mobilebridge.TailscaleInfo{Problem: "no_magicdns"}, "no_magicdns"},
		{mobilebridge.TailscaleInfo{Name: tsUp.Name}, "no_certs"},
	} {
		t.Run(tc.want, func(t *testing.T) {
			lab := newTailscaleLab(t)
			lab.bridge.QueryTS = func() mobilebridge.TailscaleInfo { return tc.info }
			if _, err := lab.bridge.Enable(); err != nil {
				t.Fatal(err)
			}
			_, err := lab.bridge.SetUseTailscale(true)
			if got := failureReason(t, err); got != tc.want {
				t.Fatalf("reason = %q, want %q", got, tc.want)
			}
			if len(lab.applied) != 0 || lab.tunnel.stops != 0 || lab.state(t).UseTailscale {
				t.Fatalf("a failed check changed something: applied=%v stops=%d", lab.applied, lab.tunnel.stops)
			}
		})
	}
}

func TestUseTailscaleMapsServeFailures(t *testing.T) {
	for _, tc := range []struct {
		err    error
		reason string
		detail string
	}{
		{&mobilebridge.ServePortTakenError{Holder: "http://127.0.0.1:8080"}, "port_in_use", "http://127.0.0.1:8080"},
		{errors.New("exit status 1: Access denied: serve config denied"), "needs_operator", ""},
		{errors.New("exit status 1: serve: unsupported target"), "serve_failed", "exit status 1: serve: unsupported target"},
	} {
		t.Run(tc.reason, func(t *testing.T) {
			lab := newTailscaleLab(t)
			lab.bridge.ApplyServe = func(int) error { return tc.err }
			if _, err := lab.bridge.Enable(); err != nil {
				t.Fatal(err)
			}
			_, err := lab.bridge.SetUseTailscale(true)
			var failure *TailscaleFailure
			if !errors.As(err, &failure) || failure.Reason != tc.reason || failure.Detail != tc.detail {
				t.Fatalf("err = %v, want %s (%q)", err, tc.reason, tc.detail)
			}
			if lab.tunnel.stops != 0 || len(lab.probes) != 0 {
				t.Fatal("the tunnel stopped or the link was probed after serve failed")
			}
		})
	}
}

func TestUseTailscaleStopsTheTunnelOnlyAfterTheLinkAnswers(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.Enable(); err != nil {
		t.Fatal(err)
	}
	lab.probe = errors.New("timeout")
	_, err := lab.bridge.SetUseTailscale(true)
	if got := failureReason(t, err); got != "unreachable" {
		t.Fatalf("reason = %q, want unreachable", got)
	}
	if lab.tunnel.stops != 0 || lab.state(t).UseTailscale || lab.cleared != 1 {
		t.Fatalf("unreachable link: stops=%d cleared=%d; want the tunnel kept and AO's new route removed", lab.tunnel.stops, lab.cleared)
	}

	lab.probe = nil
	res, err := lab.bridge.SetUseTailscale(true)
	if err != nil {
		t.Fatal(err)
	}
	if lab.probes[len(lab.probes)-1] != "https://"+tsUp.Name {
		t.Fatalf("probed %v", lab.probes)
	}
	st := lab.state(t)
	if lab.tunnel.stops != 1 || !st.UseTailscale || !st.NoPublicTunnel || !st.SecurePairing || !res.UseTailscale {
		t.Fatalf("stops=%d state=%+v", lab.tunnel.stops, st)
	}
	secure := mobilebridge.Endpoint{Kind: mobilebridge.KindTailscale, Host: tsUp.Name, Port: 443, Secure: true}
	found := false
	for _, e := range res.Endpoints {
		found = found || e == secure
	}
	if !found {
		t.Fatalf("endpoints = %+v, want the Tailscale HTTPS link", res.Endpoints)
	}
}

func TestUseTailscaleSavedWhileOffSkipsTheTunnelOnEnable(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.SetUseTailscale(true); err != nil {
		t.Fatal(err)
	}
	if len(lab.applied) != 0 || len(lab.probes) != 0 || !lab.state(t).UseTailscale {
		t.Fatal("turning on while off must only check and save")
	}
	res, err := lab.bridge.Enable()
	if err != nil {
		t.Fatal(err)
	}
	if lab.tunnel.startedOn != 0 || len(lab.applied) != 1 || !res.UseTailscale || !res.NoPublicTunnel {
		t.Fatalf("enable: tunnel started on %d, applied %v", lab.tunnel.startedOn, lab.applied)
	}
	if _, err := lab.bridge.Regenerate(); err != nil {
		t.Fatal(err)
	}
	if lab.tunnel.startedOn != 0 || !lab.state(t).UseTailscale {
		t.Fatal("a new password brought the tunnel back")
	}
}

func TestUseTailscaleSavedChoiceThatFailsKeepsTheTunnelOff(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.SetUseTailscale(true); err != nil {
		t.Fatal(err)
	}
	if _, err := lab.bridge.Enable(); err != nil {
		t.Fatal(err)
	}
	lab.setProbe(errors.New("timeout"))
	if _, err := lab.bridge.SetUseTailscale(true); failureReason(t, err) != "unreachable" {
		t.Fatalf("err = %v", err)
	}
	st := lab.state(t)
	if !st.UseTailscale || !st.NoPublicTunnel || lab.tunnel.startedOn != 0 {
		t.Fatalf("state=%+v tunnel=%d; want the choice kept and no tunnel", st, lab.tunnel.startedOn)
	}
	if lab.advertisesTailnet() || lab.bridge.Status().SecurePairing.Reason != "unreachable" {
		t.Fatal("a link that failed its check is still advertised")
	}
}

func TestUseTailscaleOffWhileOffLeavesALANOnlyComputerAlone(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.EnableLANOnly(); err != nil {
		t.Fatal(err)
	}
	if _, err := lab.bridge.SetUseTailscale(false); err != nil {
		t.Fatal(err)
	}
	if st := lab.state(t); !st.NoPublicTunnel || lab.tunnel.startedOn != 0 {
		t.Fatalf("state=%+v tunnel=%d; want LAN-only kept", st, lab.tunnel.startedOn)
	}
}

func TestUseTailscaleOffBringsTheTunnelBack(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.Enable(); err != nil {
		t.Fatal(err)
	}
	if _, err := lab.bridge.SetUseTailscale(true); err != nil {
		t.Fatal(err)
	}
	lab.tunnel.startedOn = 0
	res, err := lab.bridge.SetUseTailscale(false)
	if err != nil {
		t.Fatal(err)
	}
	if res.UseTailscale || res.NoPublicTunnel || lab.tunnel.startedOn != 3011 || lab.cleared != 0 {
		t.Fatalf("off: %+v tunnel=%d cleared=%d", res, lab.tunnel.startedOn, lab.cleared)
	}
	if _, err := lab.bridge.SetSecurePairing(false); err != nil {
		t.Fatal(err)
	}
}

func TestUseTailscaleWorksOnATunnelOnlyHost(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.EnableTunnelOnly(); err != nil {
		t.Fatal(err)
	}
	res, err := lab.bridge.SetUseTailscale(true)
	if err != nil {
		t.Fatal(err)
	}
	secure := mobilebridge.Endpoint{Kind: mobilebridge.KindTailscale, Host: tsUp.Name, Port: 443, Secure: true}
	if len(res.Endpoints) != 1 || res.Endpoints[0] != secure || lab.tunnel.stops != 1 {
		t.Fatalf("endpoints = %+v stops=%d", res.Endpoints, lab.tunnel.stops)
	}
	if _, err := lab.bridge.EnableTunnelOnly(); err == nil {
		t.Fatal("tunnel-only setup took over a Tailscale-only host")
	}
	if _, err := lab.bridge.SetUseTailscale(false); err != nil {
		t.Fatal(err)
	}
	if st := lab.state(t); st.SecurePairing || st.ServeCleanupPending || lab.cleared != 1 || lab.tunnel.startedOn != 3011 {
		t.Fatalf("off on a tunnel-only host: state=%+v cleared=%d", st, lab.cleared)
	}
}

func TestUseTailscaleClosesTheLANPortAndOffOpensIt(t *testing.T) {
	bind := func(lab *tailscaleLab) string { return lab.bridge.LAN.(*fakeLAN).bindHost }
	hasLAN := func(res MobileStatusResponse) bool {
		for _, e := range res.Endpoints {
			if e.Kind == mobilebridge.KindLAN {
				return true
			}
		}
		return false
	}

	lab := newTailscaleLab(t)
	if _, err := lab.bridge.Enable(); err != nil {
		t.Fatal(err)
	}
	password := lab.state(t).Password
	res, err := lab.bridge.SetUseTailscale(true)
	if err != nil {
		t.Fatal(err)
	}
	if bind(lab) != "127.0.0.1" || !res.Enabled || res.Port != 3011 || hasLAN(res) || lab.state(t).Password != password {
		t.Fatalf("on while running: bound %s, %+v", bind(lab), res)
	}
	if _, err := lab.bridge.EnableLANOnly(); err == nil {
		t.Fatal("LAN setup opened a Tailscale-only computer")
	}
	if err := lab.bridge.Disable(); err != nil {
		t.Fatal(err)
	}
	if res, err = lab.bridge.Enable(); err != nil || bind(lab) != "127.0.0.1" || hasLAN(res) {
		t.Fatalf("access off and on: bound %s, %+v, %v", bind(lab), res, err)
	}
	st := lab.state(t)
	lab.bridge.LAN = &fakeLAN{}
	if err := lab.bridge.RestoreOnBoot(st); err != nil || bind(lab) != "127.0.0.1" {
		t.Fatalf("restart: bound %s, %v", bind(lab), err)
	}
	if res, err = lab.bridge.SetUseTailscale(false); err != nil || bind(lab) != "0.0.0.0" || !hasLAN(res) {
		t.Fatalf("off: bound %s, %+v, %v", bind(lab), res, err)
	}

	st.TailscaleOnly = false
	if err := mobilebridge.Save(lab.bridge.ConfigPath, st); err != nil {
		t.Fatal(err)
	}
	lab.bridge.LAN = &fakeLAN{}
	if err := lab.bridge.RestoreOnBoot(st); err != nil {
		t.Fatal(err)
	}
	if res, err = lab.bridge.SetUseTailscale(true); err != nil || bind(lab) != "0.0.0.0" || !hasLAN(res) {
		t.Fatalf("a choice saved before the LAN port closed: bound %s, %+v, %v", bind(lab), res, err)
	}
}

func TestStartRemoteAccessKeepsUseTailscale(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.Enable(); err != nil {
		t.Fatal(err)
	}
	if _, err := lab.bridge.SetUseTailscale(true); err != nil {
		t.Fatal(err)
	}
	lab.tunnel.startedOn = 0
	if _, err := lab.bridge.StartRemoteAccess(); err != nil {
		t.Fatal(err)
	}
	if st := lab.state(t); !st.UseTailscale || !st.NoPublicTunnel || lab.tunnel.startedOn != 0 {
		t.Fatalf("state=%+v tunnel=%d; want Tailscale kept and no tunnel", st, lab.tunnel.startedOn)
	}
}

func TestUseTailscaleRecordsTheRouteItInstalls(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.Enable(); err != nil {
		t.Fatal(err)
	}
	if _, err := lab.bridge.SetUseTailscale(true); err != nil {
		t.Fatal(err)
	}
	if got := lab.state(t).ServePort; got != 3011 {
		t.Fatalf("ServePort = %d, want 3011", got)
	}
	if err := lab.bridge.Disable(); err != nil {
		t.Fatal(err)
	}
	if st := lab.state(t); st.ServePort != 0 || st.ServeCleanupPending || lab.cleared != 1 {
		t.Fatalf("after disable: state=%+v cleared=%d", st, lab.cleared)
	}
}

func TestARestartChecksTheTailnetLinkBeforeAdvertisingIt(t *testing.T) {
	for _, tc := range []struct {
		name   string
		probe  error
		reason string
	}{
		{"answers", nil, ""},
		{"unreachable", errors.New("timeout"), "unreachable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			lab := newTailscaleLab(t)
			if _, err := lab.bridge.SetUseTailscale(true); err != nil {
				t.Fatal(err)
			}
			st := lab.state(t)
			st.Enabled, st.Password, st.LastPort = true, "pw", 3011
			if err := mobilebridge.Save(lab.bridge.ConfigPath, st); err != nil {
				t.Fatal(err)
			}
			release := make(chan error)
			lab.bridge.ProbeTailscale = func(string) error { return <-release }
			if err := lab.bridge.RestoreOnBoot(st); err != nil {
				t.Fatal(err)
			}
			if lab.bridge.Status().SecurePairing.Reason != "checking" || lab.advertisesTailnet() {
				t.Fatal("the link was advertised before it answered")
			}
			release <- tc.probe
			waitForReason(t, lab.bridge, tc.reason)
			if lab.advertisesTailnet() != (tc.probe == nil) || lab.tunnel.startedOn != 0 {
				t.Fatalf("advertised = %v, tunnel = %d", lab.advertisesTailnet(), lab.tunnel.startedOn)
			}
		})
	}
}

func TestUseTailscaleRemovesANewRouteWhenSavingTheChoiceFails(t *testing.T) {
	lab := newTailscaleLab(t)
	if _, err := lab.bridge.Enable(); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(lab.bridge.ConfigPath)
	lab.bridge.ProbeTailscale = func(string) error {
		if err := os.Rename(dir, dir+".kept"); err != nil {
			return err
		}
		return os.WriteFile(dir, nil, 0o600)
	}
	_, err := lab.bridge.SetUseTailscale(true)
	var failure *TailscaleFailure
	if err == nil || errors.As(err, &failure) {
		t.Fatalf("err = %v, want the save error", err)
	}
	if lab.cleared != 1 {
		t.Fatalf("cleared = %d, want the new route removed", lab.cleared)
	}
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(dir+".kept", dir); err != nil {
		t.Fatal(err)
	}
	if st := lab.state(t); st.UseTailscale || !st.ServeCleanupPending || st.ServePort != 3011 {
		t.Fatalf("state=%+v; want the route still tracked for cleanup", st)
	}
}

func TestMobileTailscaleRouteRequiresEnabled(t *testing.T) {
	for _, body := range []string{`{}`, `{"enabled":null}`} {
		c := &MobileController{Bridge: &fakeBridge{tailscaleErr: errors.New("called")}}
		rr := httptest.NewRecorder()
		c.Tailscale(rr, httptest.NewRequest(http.MethodPost, "/api/v1/mobile/tailscale", strings.NewReader(body)))
		if rr.Code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400", body, rr.Code)
		}
	}
	c := &MobileController{Bridge: &fakeBridge{}}
	rr := httptest.NewRecorder()
	c.Tailscale(rr, httptest.NewRequest(http.MethodPost, "/api/v1/mobile/tailscale", strings.NewReader(`{"enabled":false}`)))
	if rr.Code != http.StatusOK {
		t.Fatalf("explicit false: status = %d", rr.Code)
	}
}

func TestMobileTailscaleRouteAnswersAFailedCheckWithItsReason(t *testing.T) {
	c := &MobileController{Bridge: &fakeBridge{tailscaleErr: &TailscaleFailure{Reason: "port_in_use", Detail: "http://127.0.0.1:8080"}}}
	rr := httptest.NewRecorder()
	c.Tailscale(rr, httptest.NewRequest(http.MethodPost, "/api/v1/mobile/tailscale", strings.NewReader(`{"enabled":true}`)))
	if rr.Code != http.StatusConflict {
		t.Fatalf("status = %d body=%s", rr.Code, rr.Body.String())
	}
	var got envelope.APIError
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Code != "MOBILE_TAILSCALE" || got.Details["reason"] != "port_in_use" || got.Details["detail"] != "http://127.0.0.1:8080" {
		t.Fatalf("error = %+v", got)
	}
}

func TestLocalOnlyStaysOffTheNetworkWhenTheSavedConfigIsUnreadable(t *testing.T) {
	lab := newTailscaleLab(t)
	lab.bridge.LocalOnly = true
	if err := os.MkdirAll(filepath.Dir(lab.bridge.ConfigPath), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lab.bridge.ConfigPath, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := lab.bridge.Enable(); err != nil {
		t.Fatal(err)
	}
	st, err := mobilebridge.Load(lab.bridge.ConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	if host := lab.bridge.LAN.(*fakeLAN).bindHost; host != "127.0.0.1" || !st.TailscaleOnly || !st.UseTailscale {
		t.Fatalf("bound %s with state %+v", host, st)
	}
}
