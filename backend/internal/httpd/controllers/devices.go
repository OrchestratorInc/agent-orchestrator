package controllers

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/devices"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// DeviceService is the device surface the controller drives.
type DeviceService interface {
	Status(ctx context.Context) devices.Status
	// Support is Status without platforms or devices, answered without
	// listing anything.
	Support(ctx context.Context) devices.Status
	SetAvailable(available bool)
	Setup(ctx context.Context) (devices.Status, error)
	Open(ctx context.Context, id domain.SessionID, req devices.OpenRequest) (devices.Lease, error)
	// A session holds at most one device per platform. An empty platform means
	// the session's only device; with two, actions an agent takes (install,
	// launch, screenshot, close) refuse, and viewer calls get the most
	// recently opened.
	Lease(id domain.SessionID, platform ports.DevicePlatform) (devices.Lease, bool)
	LiveLeases(ctx context.Context, id domain.SessionID) []devices.Lease
	Close(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, shutdown bool) error
	Install(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, req devices.InstallRequest) (devices.Installed, error)
	Launch(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, req devices.LaunchRequest) (devices.Launched, error)
	Screenshot(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform) ([]byte, error)
	PressButton(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, button string) error
	SetQuality(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform, quality ports.DeviceStreamQuality) error
	HubTarget(ctx context.Context, id domain.SessionID, platform ports.DevicePlatform) (ports.DeviceHubEndpoint, devices.Lease, context.Context, error)
	// Watch records a viewer on the session's device of platform until the
	// returned func runs, so a device someone watches is never put to sleep.
	Watch(id domain.SessionID, platform ports.DevicePlatform) func()
	// A QR code an Android phone scans to pair over Wireless debugging, and how
	// pairing with it goes.
	StartWirelessPairing(ctx context.Context) (devices.WirelessPairing, error)
	WirelessPairingStatus(id string) (devices.WirelessPairing, bool)
	CancelWirelessPairing(id string)
}

// devicePlatform reads an optional platform, writing a 400 when it is neither
// ios nor android.
func devicePlatform(w http.ResponseWriter, r *http.Request, raw string) (ports.DevicePlatform, bool) {
	raw = strings.TrimSpace(raw)
	if raw != "" && raw != string(ports.DevicePlatformIOS) && raw != string(ports.DevicePlatformAndroid) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "PLATFORM_INVALID", "platform must be ios or android", nil)
		return "", false
	}
	return ports.DevicePlatform(raw), true
}

// DeviceSessionReader reads the session a device route names.
type DeviceSessionReader interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
}

// DevicesController exposes simulators and emulators to sessions, the
// desktop Device tab, and the phone.
type DevicesController struct {
	Svc          DeviceService
	Sessions     DeviceSessionReader
	Capabilities SessionCapabilityValidator
}

// Register adds the device routes.
func (c *DevicesController) Register(r chi.Router) {
	r.Get("/devices", c.status)
	r.Put("/devices/availability", c.setAvailability)
	r.Post("/devices/setup", c.setup)
	c.registerPairing(r)
	r.Get("/sessions/{sessionId}/device", c.get)
	r.Post("/sessions/{sessionId}/device/open", c.open)
	r.Post("/sessions/{sessionId}/device/install", c.install)
	r.Post("/sessions/{sessionId}/device/launch", c.launch)
	r.Post("/sessions/{sessionId}/device/close", c.closeDevice)
	r.Post("/sessions/{sessionId}/device/button", c.pressButton)
	r.Post("/sessions/{sessionId}/device/quality", c.setQuality)
	r.Get("/sessions/{sessionId}/device/screenshot", c.screenshot)
	r.Get("/sessions/{sessionId}/device/hub/*", c.hub)
}

func (c *DevicesController) status(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/devices")
		return
	}
	if r.URL.Query().Get("summary") == "true" {
		envelope.WriteJSON(w, http.StatusOK, deviceStatusView(c.Svc.Support(r.Context())))
		return
	}
	envelope.WriteJSON(w, http.StatusOK, deviceStatusView(c.Svc.Status(r.Context())))
}

// setAvailability is how the desktop app's Developer mode turns devices on and
// off. The daemon keeps it in memory, so devices are off after every restart
// until the desktop connects again.
func (c *DevicesController) setAvailability(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPut, "/api/v1/devices/availability")
		return
	}
	var req DeviceAvailabilityRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "DEVICE_AVAILABILITY_INVALID", "enabled must be true or false", nil)
		return
	}
	c.Svc.SetAvailable(*req.Enabled)
	envelope.WriteJSON(w, http.StatusOK, DeviceAvailabilityResponse{Enabled: *req.Enabled})
}

func (c *DevicesController) setup(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/devices/setup")
		return
	}
	status, err := c.Svc.Setup(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, deviceStatusView(status))
}

// registerPairing adds the routes that pair an Android phone over Wireless
// debugging.
func (c *DevicesController) registerPairing(r chi.Router) {
	r.Post("/devices/wireless-pairings", c.startPairing)
	r.Get("/devices/wireless-pairings/{pairingId}", c.getPairing)
	r.Delete("/devices/wireless-pairings/{pairingId}", c.cancelPairing)
}

func (c *DevicesController) startPairing(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/devices/wireless-pairings")
		return
	}
	pairing, err := c.Svc.StartWirelessPairing(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, WirelessPairingResponse{Pairing: wirelessPairingView(pairing)})
}

func (c *DevicesController) getPairing(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/devices/wireless-pairings/{pairingId}")
		return
	}
	pairing, ok := c.Svc.WirelessPairingStatus(chi.URLParam(r, "pairingId"))
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "DEVICE_PAIRING_NOT_FOUND", "No pairing with that id is under way.", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, WirelessPairingResponse{Pairing: wirelessPairingView(pairing)})
}

func (c *DevicesController) cancelPairing(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/devices/wireless-pairings/{pairingId}")
		return
	}
	c.Svc.CancelWirelessPairing(chi.URLParam(r, "pairingId"))
	w.WriteHeader(http.StatusNoContent)
}

func wirelessPairingView(p devices.WirelessPairing) WirelessPairingView {
	view := WirelessPairingView{ID: p.ID, QR: p.QR, State: string(p.State), Message: p.Message, ExpiresAt: p.ExpiresAt}
	if p.Device != nil {
		device := deviceSummaryView(*p.Device)
		view.Device = &device
	}
	return view
}

// session loads the routed session. Mutations also need a live session and,
// when the caller presents one, a valid capability: an agent can only drive
// its own session's device.
func (c *DevicesController) session(w http.ResponseWriter, r *http.Request, mutate bool) (domain.SessionID, bool) {
	id := sessionID(r)
	if c.Sessions == nil {
		return id, true
	}
	sess, err := c.Sessions.Get(r.Context(), id)
	if err != nil {
		envelope.WriteError(w, r, err)
		return id, false
	}
	if !mutate {
		return id, true
	}
	if sess.IsTerminated {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "SESSION_TERMINATED", "Session is terminated", nil)
		return id, false
	}
	if capability := strings.TrimSpace(r.Header.Get(browserCapabilityHeader)); capability != "" && c.Capabilities != nil &&
		!c.Capabilities.Valid(id, capability, sess.Metadata.BrowserCapabilityVerifier) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "DEVICE_CAPABILITY_INVALID", "The capability does not belong to this session", nil)
		return id, false
	}
	return id, true
}

func (c *DevicesController) get(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/sessions/{sessionId}/device")
		return
	}
	id, ok := c.session(w, r, false)
	if !ok {
		return
	}
	platform, ok := devicePlatform(w, r, r.URL.Query().Get("platform"))
	if !ok {
		return
	}
	resp := SessionDeviceResponse{}
	held := c.Svc.LiveLeases(r.Context(), id)
	pick := -1
	for i, lease := range held {
		resp.Leases = append(resp.Leases, deviceLeaseView(lease))
		// Oldest first: with no platform named the last one, the most recently
		// opened, is the lease (what a viewer from before two devices shows).
		if platform == "" || lease.Device.Platform == platform {
			pick = i
		}
	}
	if pick >= 0 {
		resp.Lease = &resp.Leases[pick]
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}

func (c *DevicesController) open(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/device/open")
		return
	}
	id, ok := c.session(w, r, true)
	if !ok {
		return
	}
	var in OpenSessionDeviceRequest
	if !decodeOptionalJSON(w, r, &in) {
		return
	}
	platform, ok := devicePlatform(w, r, in.Platform)
	if !ok {
		return
	}
	lease, err := c.Svc.Open(deviceUse(r), id, devices.OpenRequest{Platform: platform, DeviceID: strings.TrimSpace(in.DeviceID), Own: in.Own, Model: strings.TrimSpace(in.Model)})
	writeLease(w, r, lease, err)
}

func (c *DevicesController) install(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/device/install")
		return
	}
	id, ok := c.session(w, r, true)
	if !ok {
		return
	}
	var in InstallSessionDeviceRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	platform, ok := devicePlatform(w, r, in.Platform)
	if !ok {
		return
	}
	out, err := c.Svc.Install(r.Context(), id, platform, devices.InstallRequest{Path: in.Path, Fingerprint: in.Fingerprint, Toolchain: in.Toolchain, Private: in.Private})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	lease := deviceLeaseView(out.Lease)
	build := DeviceBuild{Reused: out.Reused, Shared: out.Shared, NotShared: out.NotShared}
	if out.Reused {
		build.SavedAt = &out.SavedAt
	}
	envelope.WriteJSON(w, http.StatusOK, SessionDeviceResponse{Lease: &lease, Build: &build})
}

func (c *DevicesController) launch(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/device/launch")
		return
	}
	id, ok := c.session(w, r, true)
	if !ok {
		return
	}
	var in LaunchSessionDeviceRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	platform, ok := devicePlatform(w, r, in.Platform)
	if !ok {
		return
	}
	out, err := c.Svc.Launch(r.Context(), id, platform, devices.LaunchRequest{AppID: in.AppID, DevServerPort: in.DevServerPort})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	lease := deviceLeaseView(out.Lease)
	res := SessionDeviceResponse{Lease: &lease}
	if out.DevServerPort != 0 {
		res.DevServer = &DeviceDevServer{Port: out.DevServerPort, Answering: !out.DevServerSilent}
	}
	envelope.WriteJSON(w, http.StatusOK, res)
}

func (c *DevicesController) closeDevice(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/device/close")
		return
	}
	id, ok := c.session(w, r, true)
	if !ok {
		return
	}
	var in CloseSessionDeviceRequest
	if !decodeOptionalJSON(w, r, &in) {
		return
	}
	platform, ok := devicePlatform(w, r, in.Platform)
	if !ok {
		return
	}
	if err := c.Svc.Close(deviceUse(r), id, platform, in.Shutdown); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionDeviceResponse{})
}

func (c *DevicesController) pressButton(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/device/button")
		return
	}
	id, ok := c.session(w, r, true)
	if !ok {
		return
	}
	var in PressSessionDeviceButtonRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	platform, ok := devicePlatform(w, r, in.Platform)
	if !ok {
		return
	}
	if err := c.Svc.PressButton(r.Context(), id, platform, in.Button); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	lease, _ := c.Svc.Lease(id, platform)
	writeLease(w, r, lease, nil)
}

func (c *DevicesController) setQuality(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/device/quality")
		return
	}
	id, ok := c.session(w, r, true)
	if !ok {
		return
	}
	var in SetSessionDeviceQualityRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	platform, ok := devicePlatform(w, r, in.Platform)
	if !ok {
		return
	}
	if err := c.Svc.SetQuality(r.Context(), id, platform, ports.DeviceStreamQuality(in.Quality)); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	lease, _ := c.Svc.Lease(id, platform)
	writeLease(w, r, lease, nil)
}

func (c *DevicesController) screenshot(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/sessions/{sessionId}/device/screenshot")
		return
	}
	id, ok := c.session(w, r, false)
	if !ok {
		return
	}
	platform, ok := devicePlatform(w, r, r.URL.Query().Get("platform"))
	if !ok {
		return
	}
	png, err := c.Svc.Screenshot(deviceUse(r), id, platform)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(png) //nolint:gosec // G705: device pixels served as image/png with nosniff, never as a document

}

// deviceUse is the request's context, marked as a person looking at the
// device unless an agent sent it: the Device tab and the phone opening a
// device or fetching its frames do not hold it against another device someone
// opens next, an agent's calls do (devices.AsViewer).
func deviceUse(r *http.Request) context.Context {
	if fromAgent(r) {
		return r.Context()
	}
	return devices.AsViewer(r.Context())
}

// hub streams the leased device from the provider's hub. Only the stream,
// its input socket and screenshots for the session's own device pass; the
// hub's token is added here and never reaches the client.
func (c *DevicesController) hub(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "DEVICE_HUB_NOT_FOUND", "Device support is not available", nil)
		return
	}
	id, ok := c.session(w, r, false)
	if !ok {
		return
	}
	platform, ok := devicePlatform(w, r, r.URL.Query().Get("platform"))
	if !ok {
		return
	}
	endpoint, lease, leaseCtx, err := c.Svc.HubTarget(r.Context(), id, platform)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	// The connection lives only as long as the lease: releasing the device, or
	// another session taking it, closes the stream and the touch socket.
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(leaseCtx, cancel)
	defer stop()
	r = r.WithContext(ctx)
	tail, _, err := wildcardPath(r)
	if err != nil || !devices.HubRouteAllowed(lease.Device, tail, r.URL.Query().Get("device")) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "DEVICE_HUB_NOT_FOUND", "Not a device stream route", nil)
		return
	}
	defer c.Svc.Watch(id, lease.Device.Platform)()
	target, err := url.Parse(endpoint.Origin)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if wantsPacedInput(r, tail) {
		pacedInput(w, r, target, tail, endpoint.Headers)
		return
	}
	proxy := &httputil.ReverseProxy{
		Transport:     previewTransport,
		FlushInterval: -1,
		Rewrite: func(req *httputil.ProxyRequest) {
			req.SetURL(target)
			req.Out.Host = target.Host
			req.Out.URL.Path = "/" + tail
			req.Out.URL.RawPath = ""
			// repeat, pace and platform are for this proxy, not the hub.
			forwarded := req.In.URL.Query()
			forwarded.Del("repeat")
			forwarded.Del("pace")
			forwarded.Del("platform")
			req.Out.URL.RawQuery = forwarded.Encode()
			for _, name := range []string{"Authorization", "Proxy-Authorization", "Cookie", "Origin", browserCapabilityHeader} {
				req.Out.Header.Del(name)
			}
			// The catalog is cut down on the way back, so the hub must send it
			// whole and as plain JSON.
			if tail == devices.HubCatalogRoute {
				req.Out.Header.Del("If-None-Match")
				req.Out.Header.Del("Accept-Encoding")
			}
			for name, value := range endpoint.Headers {
				req.Out.Header.Set(name, value)
			}
		},
		ModifyResponse: func(res *http.Response) error {
			// A still screen never paints in an <img> viewer until the next part
			// starts: send the last frame again once the stream goes quiet. A
			// native viewer paints every part it gets, so it asks for none
			// (repeat=0): the repeats were duplicate full-size frames.
			if strings.HasSuffix(tail, "/stream.mjpeg") && res.StatusCode == http.StatusOK && r.URL.Query().Get("repeat") != "0" {
				res.Body = devices.StillFrameStream(res.Body, 0)
			}
			if tail == devices.HubCatalogRoute && res.StatusCode == http.StatusOK {
				return ownCatalog(res, lease.Device.ID)
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Device stream unavailable", http.StatusBadGateway)
		},
	}
	proxy.ServeHTTP(w, r)
}

// ownCatalog swaps the hub's catalog of every simulator for one holding only
// the session's own.
func ownCatalog(res *http.Response, deviceID string) error {
	body, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	_ = res.Body.Close()
	if err != nil {
		return err
	}
	own, err := devices.HubCatalogFor(body, deviceID)
	if err != nil {
		return err
	}
	res.Body = io.NopCloser(bytes.NewReader(own))
	res.ContentLength = int64(len(own))
	res.Header.Set("Content-Length", strconv.Itoa(len(own)))
	res.Header.Del("ETag")
	res.Header.Set("Cache-Control", "no-store")
	return nil
}

// decodeOptionalJSON accepts an empty body as the zero value.
func decodeOptionalJSON(w http.ResponseWriter, r *http.Request, out any) bool {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err == nil && len(bytes.TrimSpace(body)) > 0 {
		err = decodeJSON(&http.Request{Body: io.NopCloser(bytes.NewReader(body))}, out)
	}
	if err != nil && !errors.Is(err, io.EOF) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return false
	}
	return true
}

func writeLease(w http.ResponseWriter, r *http.Request, lease devices.Lease, err error) {
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	view := deviceLeaseView(lease)
	envelope.WriteJSON(w, http.StatusOK, SessionDeviceResponse{Lease: &view})
}

func deviceStatusView(s devices.Status) DeviceStatusResponse {
	out := DeviceStatusResponse{
		Available: s.Available,
		Enabled:   s.Enabled,
		State:     string(s.State),
		Error:     s.Error,
		Platforms: make([]DevicePlatformStatus, 0, len(s.Platforms)),
		Devices:   make([]DeviceSummary, 0, len(s.Devices)),
		Leases:    make([]DeviceLease, 0, len(s.Leases)),
	}
	for _, p := range s.Platforms {
		out.Platforms = append(out.Platforms, DevicePlatformStatus{Platform: string(p.Platform), Available: p.Available, Reason: p.Reason, Phones: p.Phones, CanCreate: p.CanCreate})
	}
	for _, d := range s.Devices {
		view := deviceSummaryView(d)
		view.MadeFor = string(s.MadeFor[d.ID])
		out.Devices = append(out.Devices, view)
	}
	for _, l := range s.Leases {
		out.Leases = append(out.Leases, deviceLeaseView(l))
	}
	return out
}

func deviceSummaryView(d ports.DeviceInfo) DeviceSummary {
	return DeviceSummary{ID: d.ID, Name: d.Name, Platform: string(d.Platform), Version: d.Version, Booted: d.Booted, Physical: d.Physical, Problem: string(d.Problem), Wireless: d.Wireless}
}

func deviceLeaseView(l devices.Lease) DeviceLease {
	return DeviceLease{
		SessionID:   l.SessionID,
		Provider:    l.Provider,
		Device:      deviceSummaryView(l.Device),
		Reason:      l.Reason,
		AgentDevice: DeviceAgentControl{Command: l.AgentControl.Command, Args: append([]string{}, l.AgentControl.Args...)},
		OpenedAt:    l.OpenedAt,
		Suspended:   l.Suspended,
		Starting:    l.Starting,
	}
}
