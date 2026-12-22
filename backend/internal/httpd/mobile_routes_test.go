package httpd

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
)

// fakeMobileBridge is a no-op mobileBridge implementation. Its type is
// unexported to httpd, but the controllers.MobileController.Bridge field is
// exported and structurally typed, so any value with matching method
// signatures satisfies it from outside the package.
type fakeMobileBridge struct{}

func (fakeMobileBridge) Status() controllers.MobileStatusResponse {
	return controllers.MobileStatusResponse{}
}

func (fakeMobileBridge) Enable() (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) EnableLANOnly() (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) EnableTunnelOnly() (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) Disable() error { return nil }

func (fakeMobileBridge) Regenerate() (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) StartRemoteAccess() (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) SetSecurePairing(on bool) (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) SetKeepAwake(on bool) (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) SetBrowserRemoteAccess(on bool) (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) SetUseTailscale(on bool) (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

func (fakeMobileBridge) SetKeepAwakeLid(bool, bool) (controllers.MobileStatusResponse, error) {
	return controllers.MobileStatusResponse{}, nil
}

// newTestRouterWithMobile builds a bare router with only the mobile control
// routes mounted, backed by a fake bridge.
func newTestRouterWithMobile(t *testing.T) chi.Router {
	t.Helper()
	r := chi.NewRouter()
	mountMobile(r, &controllers.MobileController{Bridge: fakeMobileBridge{}})
	return r
}

// The mobile control routes are served on the loopback router without a
// Host/Origin gate: the desktop renderer is a browser context that always
// sends an Origin, so a localControlRequest-style gate would (wrongly) 403 the
// very client meant to call them. The "phone cannot toggle its own access"
// invariant is enforced on the LAN listener by lanControlBlock instead — see
// TestLANManagerBlocksLoopbackOnlyControlRoutes. This test pins that the
// loopback route is reachable and NOT Host-gated.
func TestMobileStatusRouteServedOnLoopbackRouter(t *testing.T) {
	r := newTestRouterWithMobile(t)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/mobile/status", nil)
	// A non-loopback Host used to force a 403; it must no longer matter here,
	// because Host-based gating is not how the phone is blocked.
	req.Host = "192.168.1.9:3011"
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("mobile status on loopback router: got %d want 200", w.Code)
	}
}

func mountMobile(r chi.Router, c *controllers.MobileController) {
	if c == nil {
		return
	}
	r.Get("/api/v1/mobile/status", c.Status)
	r.Post("/api/v1/mobile/enable", c.Enable)
	r.Post("/api/v1/mobile/enable-lan-only", c.EnableLANOnly)
	r.Post("/api/v1/mobile/enable-tunnel-only", c.EnableTunnelOnly)
	r.Post("/api/v1/mobile/remote-access", c.StartRemoteAccess)
	r.Post("/api/v1/mobile/disable", c.Disable)
	r.Post("/api/v1/mobile/regenerate", c.Regenerate)
	r.Post("/api/v1/mobile/secure-pairing", c.SecurePairing)
	r.Post("/api/v1/mobile/keep-awake", c.KeepAwake)
	r.Post("/api/v1/remote-host/account-token", c.IssueAccountToken)
	r.Post("/api/v1/remote-host/devices", c.PairDevice)
	r.Post("/api/v1/mobile/pairing-code", c.NewPairingCode)
	r.Post("/api/v1/mobile/require-device-credentials", c.RequireDeviceCredentials)
	r.Post("/api/v1/mobile/browser-control", c.BrowserRemoteAccess)
	r.Post("/api/v1/mobile/tailscale", c.Tailscale)
}

// mountMobileDevices registers the desktop-only mobile device roster. These sit
// under /api/v1/mobile deliberately: lanControlBlock already 404s that prefix on
// the LAN socket, so the "a phone must not manage the roster" invariant is
// enforced by the transport rather than by a spoofable header.
//
// The routes are mounted unconditionally, even when c.Registry is nil (a
// corrupt ~/.ao/data/mobile/push-devices.json failed to load): each handler
// answers 503 DEVICE_REGISTRY_UNAVAILABLE in that case, so the desktop can tell
// "the registry failed to load" apart from "this route doesn't exist / talking
// to an old daemon" (a 404 would be ambiguous with both). Only a nil controller
// pointer — meaning the roster surface was never wired into APIDeps at all —
// skips mounting, matching mountMobile's convention for an absent controller.
func mountMobileDevices(r chi.Router, c *controllers.MobileDevicesController) {
	if c == nil {
		return
	}
	r.Get("/api/v1/mobile/devices", c.List)
	r.Delete("/api/v1/mobile/devices/{id}", c.Remove)
}
