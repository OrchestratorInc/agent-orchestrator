package controllers

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

type tailscaleLab struct {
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
		ProbeTailscale:     func(link string) error { lab.probes = append(lab.probes, link); return lab.probe },
	}
	return lab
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
	lab.probe = errors.New("timeout")
	if _, err := lab.bridge.SetUseTailscale(true); failureReason(t, err) != "unreachable" {
		t.Fatalf("err = %v", err)
	}
	st := lab.state(t)
	if !st.UseTailscale || !st.NoPublicTunnel || lab.tunnel.startedOn != 0 {
		t.Fatalf("state=%+v tunnel=%d; want the choice kept and no tunnel", st, lab.tunnel.startedOn)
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

func TestStartRemoteAccessTurnsUseTailscaleOff(t *testing.T) {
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
	if st := lab.state(t); st.UseTailscale || st.NoPublicTunnel || lab.tunnel.startedOn != 3011 {
		t.Fatalf("state=%+v tunnel=%d", st, lab.tunnel.startedOn)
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
