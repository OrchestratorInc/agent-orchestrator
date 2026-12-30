package httpd

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

func acceptingLender() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_ = ws.Close(websocket.StatusNormalClosure, "")
	})
}

func TestLendRefusesAgentToken(t *testing.T) {
	registry, err := access.LoadRegistry(access.TokensPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := access.NewGrant(access.LevelManage, nil, time.Time{})
	_, secret, err := registry.Create("bot", grant, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	state := &authState{agents: registry}
	state.setHash(mobilebridge.HashPassword("secret12"))
	lan := NewLANManager(http.NotFoundHandler(), state, 0, slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	lan.SetLender(acceptingLender())
	req := httptest.NewRequest(http.MethodGet, lendPath+"?macHostId=h&macName=Mac", http.NoBody)
	req.RemoteAddr = "192.168.1.50:5555"
	req.Header.Set("Authorization", "Bearer "+secret)
	w := httptest.NewRecorder()
	lan.dispatch().ServeHTTP(w, req)
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "GRANT_REFUSED") {
		t.Fatalf("agent token on %s: %d %s, want 403 GRANT_REFUSED", lendPath, w.Code, w.Body)
	}
}

func dialLend(lanPort int, password string) (*http.Response, error) {
	header := http.Header{}
	if password != "" {
		header.Set("Authorization", "Bearer "+password)
	}
	ws, resp, err := websocket.Dial(context.Background(), fmt.Sprintf("ws://127.0.0.1:%d%s?macHostId=h&macName=Mac", lanPort, lendPath), &websocket.DialOptions{HTTPHeader: header})
	if ws != nil {
		_ = ws.CloseNow()
	}
	return resp, err
}

func TestLendAcceptsOwnerToken(t *testing.T) {
	m, lanPort := startLoopbackLAN(t)
	m.SetLender(acceptingLender())
	resp, err := dialLend(lanPort, "secret12")
	if err != nil || resp == nil || resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("owner on %s: err=%v resp=%v, want 101", lendPath, err, resp)
	}
}

func TestLendWithoutLenderIs404(t *testing.T) {
	_, lanPort := startLoopbackLAN(t)
	resp, err := dialLend(lanPort, "secret12")
	if err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("no lender: err=%v resp=%v, want 404", err, resp)
	}
}

func TestLendUnauthenticatedIs401(t *testing.T) {
	m, lanPort := startLoopbackLAN(t)
	m.SetLender(acceptingLender())
	resp, err := dialLend(lanPort, "")
	if err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no credential: err=%v resp=%v, want 401", err, resp)
	}
}

func TestSessionDesktopRequiresApprovedDeviceAndSecurePath(t *testing.T) {
	devices, err := mobilebridge.LoadAccessDevices(mobilebridge.AccessDevicesPath(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	device, token, err := devices.Issue("fixture", "linux", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	_, other, err := devices.Issue("other", "linux", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	lan := NewMobileLAN(http.NotFoundHandler(), "h_fixture", 0, nil, nil)
	lan.UseDeviceCredentials(devices, mobilebridge.NewPairingCodes(nil))
	lan.SetPasswordHash(mobilebridge.HashPassword("fixture-password"))
	enabled := true
	var valid func() bool
	lan.SetSessionDesktop(func(w http.ResponseWriter, r *http.Request, allowed func() bool) {
		valid = allowed
		w.WriteHeader(http.StatusNoContent)
	}, device.ID, func() bool { return enabled })
	check := func(expected int, secret, addr, host, login string) {
		t.Helper()
		r := httptest.NewRequest(http.MethodGet, "http://host.example.ts.net"+sessionDesktopPath+"?session=fixture", nil)
		r.RemoteAddr = addr
		r.Header.Set("Authorization", "Bearer "+secret)
		r.Header.Set("X-AO-Expected-Host-ID", host)
		r.Header.Set("Tailscale-User-Login", login)
		r.Header.Set("Upgrade", "websocket")
		w := httptest.NewRecorder()
		lan.dispatch().ServeHTTP(w, r)
		if w.Code != expected {
			t.Fatalf("status %d want %d", w.Code, expected)
		}
	}
	const local = "127.0.0.1:1234"
	check(403, token, "192.0.2.1:1234", "h_fixture", "user")
	check(403, token, local, "h_fixture", "")
	check(421, token, local, "h_other", "user")
	check(403, other, local, "h_fixture", "user")
	check(403, "fixture-password", local, "h_fixture", "user")
	enabled = false
	check(403, token, local, "h_fixture", "user")
	enabled = true
	lan.state.viewOnly.Store(true)
	check(403, token, local, "h_fixture", "user")
	lan.state.viewOnly.Store(false)
	check(204, token, local, "h_fixture", "user")
	if !valid() {
		t.Fatal("device not accepted")
	}
	if _, _, err = devices.Revoke(device.ID); err != nil {
		t.Fatal(err)
	}
	if valid() {
		t.Fatal("revocation left desktop authorized")
	}
}
