package controllers

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

const mobileUnencryptedWarning = "Traffic on this connection is not encrypted. Only use it on a network you trust."

type mobileBridge interface {
	Status() MobileStatusResponse
	Enable() (MobileStatusResponse, error)
	EnableLANOnly() (MobileStatusResponse, error)
	EnableTunnelOnly() (MobileStatusResponse, error)
	Disable() error
	Regenerate() (MobileStatusResponse, error)
	StartRemoteAccess() (MobileStatusResponse, error)
	SetSecurePairing(on bool) (MobileStatusResponse, error)
	SetKeepAwake(on bool) (MobileStatusResponse, error)
	SetBrowserRemoteAccess(on bool) (MobileStatusResponse, error)
	SetUseTailscale(on bool) (MobileStatusResponse, error)
	SetKeepAwakeLid(on, lidClosed bool) (MobileStatusResponse, error)
}

// MobileController exposes the Connect Mobile bridge control endpoints
// (status/enable/disable/regenerate) over the loopback API, delegating to a
// mobileBridge and stamping the unencrypted-LAN warning onto every response.
type MobileController struct{ Bridge mobileBridge }

// RemoteHostAccountTokenResponse carries a separate credential to register
// under an AO account. It is returned only to a caller with the pairing
// password or the current account credential; the Cloud account never
// receives the pairing password.
type RemoteHostAccountTokenResponse struct {
	HostID string `json:"hostId"`
	Token  string `json:"token"`
	// HostKey is the machine's Ed25519 public key, unpadded base64url, for
	// the account listing: AO Cloud then needs the machine's own signature.
	HostKey string `json:"hostKey"`
}

// IssueAccountToken returns a credential for account discovery after the caller
// proves knowledge of the host's original connection password.
func (c *MobileController) IssueAccountToken(w http.ResponseWriter, r *http.Request) {
	issuer, ok := c.Bridge.(interface {
		IssueAccountToken(string, string) (RemoteHostAccountTokenResponse, error)
	})
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotImplemented, "not_implemented", "REMOTE_HOST_ACCOUNT_TOKEN", "account pairing is unavailable", nil)
		return
	}
	password := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	accountID := strings.TrimSpace(r.Header.Get("X-AO-Account-ID"))
	var result RemoteHostAccountTokenResponse
	var err error
	// A device token is the proof: the device holds no pairing password.
	if device, ok := c.Bridge.(interface {
		IssueAccountTokenForDevice(string) (RemoteHostAccountTokenResponse, error)
	}); ok && requestscope.CredentialFrom(r.Context()).Kind == requestscope.CredentialDevice {
		result, err = device.IssueAccountTokenForDevice(accountID)
	} else {
		result, err = issuer.IssueAccountToken(password, accountID)
	}
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "REMOTE_HOST_ACCOUNT_TOKEN", "connection password required", nil)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	envelope.WriteJSON(w, http.StatusOK, result)
}

// NewPairingCode handles POST /api/v1/mobile/pairing-code. The route is
// loopback-only, so only this machine can let a new device in.
func (c *MobileController) NewPairingCode(w http.ResponseWriter, r *http.Request) {
	pairing, ok := c.Bridge.(interface {
		NewPairingCode() (PairingCodeResponse, error)
	})
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotImplemented, "not_implemented", "DEVICE_PAIRING", "device pairing is unavailable", nil)
		return
	}
	result, err := pairing.NewPairingCode()
	if errors.Is(err, errRemoteAccessOff) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "REMOTE_ACCESS_OFF", err.Error(), nil)
		return
	}
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "DEVICE_PAIRING", err.Error(), nil)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	envelope.WriteJSON(w, http.StatusOK, result)
}

// PairDevice handles POST /api/v1/remote-host/devices: a device presents a
// pairing code or the pairing password and receives its own token.
func (c *MobileController) PairDevice(w http.ResponseWriter, r *http.Request) {
	pairing, ok := c.Bridge.(interface {
		PairDevice(ctx context.Context, kind requestscope.CredentialKind, secret, name, platform string) (PairDeviceResponse, error)
	})
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotImplemented, "not_implemented", "DEVICE_PAIRING", "device pairing is unavailable", nil)
		return
	}
	// Only a pairing code or the pairing password pairs a device.
	credential := requestscope.CredentialFrom(r.Context())
	if credential.Kind != requestscope.CredentialPairingCode && credential.Kind != requestscope.CredentialPassword {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "DEVICE_PAIRING", "a pairing code is required", nil)
		return
	}
	var req PairDeviceRequest
	if r.ContentLength != 0 {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
			return
		}
	}
	secret := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	result, err := pairing.PairDevice(r.Context(), credential.Kind, secret, req.Name, req.Platform)
	switch {
	case errors.Is(err, errRemoteAccessOff):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "REMOTE_ACCESS_OFF", err.Error(), nil)
		return
	case errors.Is(err, errPairingPasswordChanged):
		envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "DEVICE_CREDENTIAL_REQUIRED", err.Error(), nil)
		return
	case errors.Is(err, errPairingCodeUsed):
		envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "PAIRING_CODE_USED", err.Error(), nil)
		return
	case errors.Is(err, mobilebridge.ErrTooManyDevices):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "TOO_MANY_DEVICES", err.Error(), nil)
		return
	case err != nil:
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "DEVICE_PAIRING", "could not pair the device", nil)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	envelope.WriteJSON(w, http.StatusOK, result)
}

// RequireDeviceCredentials handles POST /api/v1/mobile/require-device-credentials.
func (c *MobileController) RequireDeviceCredentials(w http.ResponseWriter, r *http.Request) {
	setter, ok := c.Bridge.(interface {
		SetRequireDeviceCredentials(bool) (MobileStatusResponse, error)
	})
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotImplemented, "not_implemented", "DEVICE_PAIRING", "device pairing is unavailable", nil)
		return
	}
	writeMobileSwitch(w, r, setter.SetRequireDeviceCredentials, "MOBILE_REQUIRE_DEVICE_CREDENTIALS")
}

// ViewOnly handles POST /api/v1/mobile/view-only.
func (c *MobileController) ViewOnly(w http.ResponseWriter, r *http.Request) {
	setter, ok := c.Bridge.(interface {
		SetViewOnly(bool) (MobileStatusResponse, error)
	})
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotImplemented, "not_implemented", "VIEW_ONLY_UNAVAILABLE", "view only access is unavailable", nil)
		return
	}
	writeMobileSwitch(w, r, setter.SetViewOnly, "MOBILE_VIEW_ONLY")
}

func writeMobileSwitch(w http.ResponseWriter, r *http.Request, set func(bool) (MobileStatusResponse, error), failedCode string) {
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	res, err := set(req.Enabled)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", failedCode, err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// withWarning stamps the constant unencrypted-LAN warning onto any bridge
// response. The warning is not bridge-specific state — it's always present —
// so the controller guarantees it here rather than trusting every mobileBridge
// implementation (including test fakes) to set it.
func withWarning(res MobileStatusResponse) MobileStatusResponse {
	res.Warning = mobileUnencryptedWarning
	return res
}

// Status returns the current bridge status.
func (c *MobileController) Status(w http.ResponseWriter, r *http.Request) {
	envelope.WriteJSON(w, http.StatusOK, withWarning(c.Bridge.Status()))
}

// StartRemoteAccess re-checks for a connector and starts it, leaving the
// connection password alone so an already-paired phone keeps working.
func (c *MobileController) StartRemoteAccess(w http.ResponseWriter, r *http.Request) {
	res, err := c.Bridge.StartRemoteAccess()
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_REMOTE_ACCESS", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// Enable turns the bridge on and returns the resulting status (with password).
func (c *MobileController) Enable(w http.ResponseWriter, r *http.Request) {
	res, err := c.Bridge.Enable()
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_ENABLE", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// EnableLANOnly turns on the authenticated LAN listener without starting the
// managed public tunnel. Repeating it preserves the current password.
func (c *MobileController) EnableLANOnly(w http.ResponseWriter, r *http.Request) {
	res, err := c.Bridge.EnableLANOnly()
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_ENABLE_LAN_ONLY", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// EnableTunnelOnly binds the authenticated listener to loopback for a managed
// connector without publishing its port on the host's network interfaces.
func (c *MobileController) EnableTunnelOnly(w http.ResponseWriter, r *http.Request) {
	res, err := c.Bridge.EnableTunnelOnly()
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "MOBILE_ENABLE_TUNNEL_ONLY", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// Disable turns the bridge off and returns the resulting status.
func (c *MobileController) Disable(w http.ResponseWriter, r *http.Request) {
	if err := c.Bridge.Disable(); err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_DISABLE", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(c.Bridge.Status()))
}

// Regenerate rotates the connection password and returns the resulting status.
func (c *MobileController) Regenerate(w http.ResponseWriter, r *http.Request) {
	res, err := c.Bridge.Regenerate()
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_REGEN", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// SecurePairing turns the TLS-over-Tailscale pairing mode on or off.
func (c *MobileController) SecurePairing(w http.ResponseWriter, r *http.Request) {
	var body SetSecurePairingRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "invalid_request", "MOBILE_SECURE_PAIRING", "invalid body", nil)
		return
	}
	res, err := c.Bridge.SetSecurePairing(body.Enabled)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_SECURE_PAIRING", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// KeepAwake turns the keep-this-Mac-awake option on or off.
func (c *MobileController) KeepAwake(w http.ResponseWriter, r *http.Request) {
	var body SetKeepAwakeRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "invalid_request", "MOBILE_KEEP_AWAKE", "invalid body", nil)
		return
	}
	var res MobileStatusResponse
	var err error
	if body.LidClosed != nil {
		res, err = c.Bridge.SetKeepAwakeLid(body.Enabled, *body.LidClosed)
	} else {
		res, err = c.Bridge.SetKeepAwake(body.Enabled)
	}
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_KEEP_AWAKE", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// BrowserRemoteAccess turns paired-device browser viewing and control on or
// off. Like the other mobile control routes, the LAN listener blocks this
// route so a phone cannot grant itself access.
func (c *MobileController) BrowserRemoteAccess(w http.ResponseWriter, r *http.Request) {
	var body SetBrowserRemoteAccessRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "invalid_request", "MOBILE_BROWSER_CONTROL", "invalid body", nil)
		return
	}
	res, err := c.Bridge.SetBrowserRemoteAccess(body.Enabled)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_BROWSER_CONTROL", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// Tailscale turns Use Tailscale on or off. A check that fails answers 409 with
// the reason and detail the renderer shows.
func (c *MobileController) Tailscale(w http.ResponseWriter, r *http.Request) {
	var body SetUseTailscaleRequest
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Enabled == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "invalid_request", "MOBILE_TAILSCALE", "enabled must be true or false", nil)
		return
	}
	res, err := c.Bridge.SetUseTailscale(*body.Enabled)
	var failure *TailscaleFailure
	if errors.As(err, &failure) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "MOBILE_TAILSCALE", failure.Error(), map[string]any{"reason": failure.Reason, "detail": failure.Detail})
		return
	}
	if errors.Is(err, errLocalOnly) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "MOBILE_TAILSCALE", err.Error(), nil)
		return
	}
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "MOBILE_TAILSCALE", err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, withWarning(res))
}

// LANController is the runtime hook set the concrete bridge needs. httpd's
// LANManager + authState satisfy it (adapter wired in daemon.go).
type LANController interface {
	Start(port int) (int, error)
	StartLoopback(port int) (int, error)
	Stop(ctx context.Context) error
	Running() bool
	BoundPort() int
	SetPasswordHash(hash string)
	PasswordHash() string
}

// TunnelController is the managed remote-access connector, as the bridge sees
// it. Start is idempotent and returns immediately; the connector takes tens of
// seconds to become advertisable, so callers must not block on it.
type TunnelController interface {
	Start(localPort int)
	Stop()
	// Endpoint is the advertisable tunnel, or nil while it is starting,
	// settling, or down.
	Endpoint() *mobilebridge.TunnelEndpoint
	Status() mobilebridge.TunnelStatus
}

// KeepAwakeController holds the machine awake independently of the listener.
// Start and Stop are idempotent.
type KeepAwakeController interface {
	Start() error
	Stop()
	Active() bool
	HasBattery() bool
	ConfigureLid(on, allowSetup bool) error
	LidStatus() (supported, active bool, reason string)
}

// BridgeService is the production mobileBridge. It persists state and drives
// the LAN listener. Password plaintext exists only transiently in the response.
type BridgeService struct {
	LAN         LANController
	ConfigPath  string
	DefaultPort int
	// PickLANHosts and PickTailscaleHosts resolve every advertised address.
	// Both are nil in production (daemon.go) and fall back to the real
	// candidate scans; tests inject stubs so status output does not depend on
	// the host machine's real network interfaces.
	//
	// Lists, not single addresses: the phone races every endpoint, so a machine
	// on both Wi-Fi and Ethernet must advertise both. Host and TailscaleHost are
	// derived from the head of each list so the singular fields and the list can
	// never disagree.
	PickLANHosts       func() []string
	PickTailscaleHosts func() []string
	// Secure-pairing collaborators. All nil in production (daemon.go wires the
	// real ones); tests inject fakes so no test shells out to the tailscale CLI.
	ApplyServe     func(port int) error
	ClearServe     func() error
	QueryTS        func() mobilebridge.TailscaleInfo
	ServeTarget    func() int
	ProbeTailscale func(link string) error

	// HostID is this machine's stable identity, echoed into the pairing code so
	// the phone can verify every endpoint it races against the machine it
	// actually paired with.
	HostID string

	// Tunnel is the managed remote-access connector. Nil when remote access is
	// unavailable — no usable cloudflared, or the feature switched off — in
	// which case the bridge behaves exactly as the LAN-only version did.
	Tunnel TunnelController

	// ResolveTunnel looks for a connector binary again, for the case where one
	// was installed after the daemon started. Resolution otherwise happens once
	// at boot, so a cloudflared installed from Connect Mobile stayed invisible
	// until AO was restarted. Nil in tests that set Tunnel directly.
	ResolveTunnel func() TunnelController

	LocalOnly bool
	// ConnectorInstalling reports a cloudflared install in progress, for the
	// status of a bridge that has no connector yet. Nil in tests.
	ConnectorInstalling func() bool

	// KeepAwake holds the machine awake while the user has opted in, independently
	// of the listener. Nil where the platform has no way to do it (everything but
	// macOS), which Status reports as unsupported.
	KeepAwake KeepAwakeController

	// Shared with the LAN listener. Nil disables device pairing.
	Devices *mobilebridge.AccessDevices
	Codes   *mobilebridge.PairingCodes
	// PushDevices lets revoking every device also remove its push registration.
	PushDevices DeviceRoster

	// OnBrowserRemoteAccessDisabled synchronously revokes live streams when the
	// desktop turns the additional browser-access gate off. It is nil until the
	// browser-live service is wired.
	OnBrowserRemoteAccessDisabled func()

	// transitionMu serializes every operation that changes persisted bridge
	// state, listener state, or connector state. Status deliberately does not
	// take it, so a slow listener or connector operation cannot freeze polling.
	transitionMu sync.Mutex

	// Pairing handlers must be able to finish while transitionMu drains the listener.
	pairingMu     sync.Mutex
	pairingPaused bool

	// Guards Tunnel, which ensureTunnel may replace while HTTP handlers read it.
	tunnelMu sync.RWMutex

	// refusedAccountHash is the account token digest AO Cloud last refused
	// the machine's address publish for. AO Cloud answers one 401 for a link
	// no account lists and for a listed one whose credential it does not
	// accept, so this says only that AO Cloud refuses the link. Empty once a
	// publish is accepted.
	refusedMu          sync.Mutex
	refusedAccountHash string
	// listingNudge asks the address publisher to publish now instead of
	// waiting out its backoff. Buffered so a nudge is never lost or blocks.
	listingNudgeOnce sync.Once
	listingNudge     chan struct{}
	// tunnelResolving is closed once ResolveTunnelInBackground's lookup ends.
	// Nil when no background lookup was started.
	tunnelResolving chan struct{}

	// stateMu protects only the short-lived in-memory status snapshot below. No
	// listener, filesystem, or connector call may run while it is held.
	stateMu sync.RWMutex
	// serveErr records the last Apply/Clear failure for Status.
	serveErr error
	serveRun uint64
}

func (b *BridgeService) lanHosts() []string {
	if b.PickLANHosts != nil {
		return b.PickLANHosts()
	}
	return mobilebridge.LocalLANHosts()
}

func (b *BridgeService) tailscaleHosts() []string {
	if b.PickTailscaleHosts != nil {
		return b.PickTailscaleHosts()
	}
	return mobilebridge.LocalTailscaleIPv4s()
}

// first is the head of a candidate list, or "" when there is none. Callers use
// it for the legacy singular Host/TailscaleHost fields.
func first(hosts []string) string {
	if len(hosts) == 0 {
		return ""
	}
	return hosts[0]
}

// NoteAccountListing records whether AO Cloud accepted the machine's address
// publish under the account token digest hash, so Status can tell a link AO
// Cloud accepts from one it refuses.
func (b *BridgeService) NoteAccountListing(hash string, accepted bool) {
	b.refusedMu.Lock()
	defer b.refusedMu.Unlock()
	if accepted {
		if b.refusedAccountHash == hash {
			b.refusedAccountHash = ""
		}
		return
	}
	b.refusedAccountHash = hash
}

func (b *BridgeService) accountLinkRefused(hash string) bool {
	b.refusedMu.Lock()
	defer b.refusedMu.Unlock()
	return hash != "" && b.refusedAccountHash == hash
}

// accountOwner is the account that holds the current account token, or ""
// when no token is held or its issue did not name an account.
func accountOwner(st mobilebridge.State) string {
	if st.AccountTokenHash == "" {
		return ""
	}
	return st.AccountTokenOwner
}

// ListingNudges delivers a value whenever the address publisher should
// publish again at once, such as right after a device linked the machine.
func (b *BridgeService) ListingNudges() <-chan struct{} {
	b.listingNudgeOnce.Do(func() { b.listingNudge = make(chan struct{}, 1) })
	return b.listingNudge
}

func (b *BridgeService) nudgeListing() {
	b.listingNudgeOnce.Do(func() { b.listingNudge = make(chan struct{}, 1) })
	select {
	case b.listingNudge <- struct{}{}:
	default:
	}
}

// Status reports the current bridge state, host, and port. The plaintext
// password is included only while the bridge is enabled (loopback route only).
func (b *BridgeService) Status() MobileStatusResponse {
	st, _ := mobilebridge.Load(b.ConfigPath)
	enabled := st.Enabled && b.LAN.Running()
	lan := b.lanHosts()
	ts := b.tailscaleHosts()
	if st.BindsLoopback() {
		lan, ts = nil, nil
	}
	sp := b.securePairingStatus(st.SecurePairing, enabled)
	secureHost := ""
	if (st.UseTailscale || !st.LoopbackOnly) && sp.Active {
		secureHost = sp.Host
	}
	tsHost := first(ts)
	if secureHost != "" {
		tsHost = secureHost
	}
	res := MobileStatusResponse{
		Enabled:             enabled,
		AccountLinked:       st.AccountTokenHash != "",
		AccountLinkRefused:  b.accountLinkRefused(st.AccountTokenHash),
		AccountOwner:        accountOwner(st),
		LoopbackOnly:        st.LoopbackOnly,
		NoPublicTunnel:      st.NoPublicTunnel,
		UseTailscale:        st.UseTailscale,
		Host:                first(lan),
		TailscaleHost:       tsHost,
		Port:                b.LAN.BoundPort(),
		Warning:             mobileUnencryptedWarning,
		BrowserRemoteAccess: st.BrowserRemoteAccess,
		Endpoints: mobilebridge.Endpoints(mobilebridge.EndpointInputs{
			LANHosts:       lan,
			TailscaleHosts: ts,
			Port:           b.LAN.BoundPort(),
			SecureHost:     secureHost,
			Tunnel:         b.tunnelEndpoint(),
		}),
		Tunnel:                   b.tunnelStatus(),
		HostID:                   b.HostID,
		RequireDeviceCredentials: st.RequireDeviceCredentials,
		ViewOnly:                 st.ViewOnly,
	}
	if b.Devices != nil {
		if used := b.Devices.SharedLastUsed(mobilebridge.SharedPassword); !used.IsZero() {
			res.PasswordLastUsedAt = &used
		}
	}
	// Only surface the password while the bridge is actually enabled. This route
	// is reachable only on the loopback listener (the LAN listener 404s
	// /api/v1/mobile via lanControlBlock), so the plaintext never reaches a phone.
	if enabled {
		res.Password = st.Password
	}
	res.SecurePairing = sp
	if st.ServeCleanupPending && res.SecurePairing.Reason == "" {
		res.SecurePairing.Reason = "clear_failed"
	}
	res.KeepAwake = b.keepAwakeStatus(st.KeepAwake, st.KeepAwakeLid)
	return res
}

// SetBrowserRemoteAccess persists the explicit browser-content opt-in. Turning
// it off revokes existing streams before the successful response is returned.
func (b *BridgeService) SetBrowserRemoteAccess(on bool) (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return MobileStatusResponse{}, err
	}
	st.BrowserRemoteAccess = on
	if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
		return MobileStatusResponse{}, err
	}
	if !on && b.OnBrowserRemoteAccessDisabled != nil {
		b.OnBrowserRemoteAccessDisabled()
	}
	return b.Status(), nil
}

// AdvertisedEndpoints reports how this daemon can currently be reached, for
// the phone's refresh route. Same list Status carries, so the two cannot drift.
func (b *BridgeService) AdvertisedEndpoints() []mobilebridge.Endpoint {
	st, _ := mobilebridge.Load(b.ConfigPath)
	var lan, ts []string
	secureHost := ""
	if !st.BindsLoopback() {
		lan, ts = b.lanHosts(), b.tailscaleHosts()
	}
	if st.UseTailscale || !st.LoopbackOnly {
		if sp := b.securePairingStatus(st.SecurePairing, st.Enabled && b.LAN.Running()); sp.Active {
			secureHost = sp.Host
		}
	}
	return mobilebridge.Endpoints(mobilebridge.EndpointInputs{
		LANHosts:       lan,
		TailscaleHosts: ts,
		Port:           b.LAN.BoundPort(),
		SecureHost:     secureHost,
		Tunnel:         b.tunnelEndpoint(),
	})
}

// tunnel reads the current connector without resolving one.
func (b *BridgeService) tunnel() TunnelController {
	b.tunnelMu.RLock()
	defer b.tunnelMu.RUnlock()
	return b.Tunnel
}

// ensureTunnel returns the connector, looking for a newly installed one first.
// Called where a connector is about to be needed, not on every read: probing
// the filesystem to answer a status poll would be wasteful.
func (b *BridgeService) ensureTunnel() TunnelController {
	b.awaitBootTunnel()
	if t := b.tunnel(); t != nil {
		return t
	}
	if b.ResolveTunnel == nil {
		return nil
	}
	// Resolution may inspect the filesystem. Keep it outside tunnelMu so Status
	// can continue reporting the currently known connector snapshot while that
	// work is slow. transitionMu ensures only one mutator resolves at a time.
	resolved := b.ResolveTunnel()
	if resolved == nil {
		return nil
	}
	b.tunnelMu.Lock()
	defer b.tunnelMu.Unlock()
	if b.Tunnel == nil {
		b.Tunnel = resolved
	}
	return b.Tunnel
}

// ResolveTunnelInBackground runs the boot-time connector lookup off the
// daemon's startup path. Until it finishes, status reads and ensureTunnel wait
// for its answer, so nothing reports remote access as unavailable, or looks up
// a second connector, in the moment before it lands.
func (b *BridgeService) ResolveTunnelInBackground(resolve func() TunnelController) {
	done := make(chan struct{})
	b.tunnelMu.Lock()
	b.tunnelResolving = done
	b.tunnelMu.Unlock()
	go func() {
		defer close(done)
		t := resolve()
		if t == nil {
			return
		}
		b.tunnelMu.Lock()
		defer b.tunnelMu.Unlock()
		if b.Tunnel == nil {
			b.Tunnel = t
		}
	}()
}

// awaitBootTunnel blocks until the boot-time lookup, if any, has finished. The
// lookup is bounded by the cloudflared version probe's timeout.
func (b *BridgeService) awaitBootTunnel() {
	b.tunnelMu.RLock()
	done := b.tunnelResolving
	b.tunnelMu.RUnlock()
	if done != nil {
		<-done
	}
}

func (b *BridgeService) tunnelEndpoint() *mobilebridge.TunnelEndpoint {
	t := b.tunnel()
	if t == nil {
		return nil
	}
	return t.Endpoint()
}

func (b *BridgeService) tunnelStatus() mobilebridge.TunnelStatus {
	b.awaitBootTunnel()
	t := b.tunnel()
	if t == nil {
		// Supported stays false: nothing to run yet.
		return mobilebridge.TunnelStatus{Installing: b.ConnectorInstalling != nil && b.ConnectorInstalling()}
	}
	st := t.Status()
	st.Supported = true
	return st
}

func (b *BridgeService) queryTS() mobilebridge.TailscaleInfo {
	if b.QueryTS != nil {
		return b.QueryTS()
	}
	return mobilebridge.QueryTailscale(context.Background())
}

func (b *BridgeService) applyServe(st *mobilebridge.State, port int) error {
	var err error
	if b.ApplyServe != nil {
		err = b.ApplyServe(port)
	} else {
		err = mobilebridge.NewServe().Apply(context.Background(), port, st.ServePort)
	}
	if err != nil || st.ServePort == port {
		return err
	}
	st.ServePort = port
	return mobilebridge.Save(b.ConfigPath, *st)
}

func (b *BridgeService) clearServe(st *mobilebridge.State) error {
	var err error
	if b.ClearServe != nil {
		err = b.ClearServe()
	} else {
		err = mobilebridge.NewServe().Clear(context.Background(), st.ServePort)
	}
	if err == nil {
		st.ServePort = 0
	}
	return err
}

func (b *BridgeService) serveTarget() int {
	if b.ServeTarget != nil {
		return b.ServeTarget()
	}
	return mobilebridge.NewServe().Target(context.Background())
}

func (b *BridgeService) serveError() error {
	b.stateMu.RLock()
	defer b.stateMu.RUnlock()
	return b.serveErr
}

func (b *BridgeService) setServeError(err error) uint64 {
	b.stateMu.Lock()
	defer b.stateMu.Unlock()
	b.serveErr = err
	b.serveRun++
	return b.serveRun
}

func (b *BridgeService) settleServeCheck(run uint64, err error) bool {
	b.stateMu.Lock()
	defer b.stateMu.Unlock()
	if b.serveRun != run {
		return false
	}
	b.serveErr = err
	return true
}

var errTailnetChecking = errors.New("checking the Tailscale link")

func (b *BridgeService) verifyTailnet(run uint64) {
	link := "https://" + b.queryTS().Name
	var err error
	if b.probeTailscale(link) != nil {
		err = &TailscaleFailure{Reason: "unreachable", Detail: link}
	}
	if b.settleServeCheck(run, err) && err == nil {
		b.nudgeListing()
	}
}

// securePairingStatus assembles the SecurePairing block of Status from the
// persisted mode flag and current bridge/proxy state.
func (b *BridgeService) securePairingStatus(on, bridgeUp bool) SecurePairingStatus {
	serveErr := b.serveError()
	sp := SecurePairingStatus{Enabled: on}
	if !on {
		// The mode is off, but a failed Clear may have left the proxy live —
		// report that without touching the network (no queryTS/serveTarget
		// calls when the mode is off).
		if serveErr != nil {
			sp.Reason = "clear_failed"
		}
		return sp
	}
	info := b.queryTS()
	if reason := info.Blocker(); reason != "" {
		sp.Host, sp.Reason = info.Name, reason
		return sp
	}
	sp.Available, sp.Host = true, info.Name
	if !bridgeUp {
		return sp
	}
	var failure *TailscaleFailure
	switch {
	case errors.Is(serveErr, errTailnetChecking):
		sp.Reason = "checking"
		return sp
	case errors.As(serveErr, &failure):
		sp.Reason = failure.Reason
		return sp
	case serveErr != nil:
		sp.Reason = "serve_failed"
		return sp
	}
	if b.serveTarget() != b.LAN.BoundPort() {
		sp.Reason = "port_mismatch"
		return sp
	}
	sp.Active, sp.Port = true, 443
	return sp
}

func (b *BridgeService) keepAwakeStatus(on, lidClosed bool) KeepAwakeStatus {
	if b.KeepAwake == nil {
		return KeepAwakeStatus{}
	}
	res := KeepAwakeStatus{
		Supported:  true,
		Enabled:    on,
		Active:     b.KeepAwake.Active(),
		HasBattery: b.KeepAwake.HasBattery(),
	}
	res.LidClosed = lidClosed
	res.LidSupported, res.LidActive, res.LidReason = b.KeepAwake.LidStatus()
	return res
}

// applyKeepAwakeLocked applies the user's wake choice independently of the
// mobile listener. The caller owns transitionMu.
func (b *BridgeService) applyKeepAwakeLocked(on, lidClosed bool) error {
	if b.KeepAwake == nil {
		return nil
	}
	if on {
		if err := b.KeepAwake.Start(); err != nil {
			return err
		}
		// Idle wake succeeded. Native lid failures are reported in LidReason,
		// and must not turn that success into an HTTP error.
		_ = b.KeepAwake.ConfigureLid(lidClosed, false)
		return nil
	}
	b.KeepAwake.Stop()
	return nil
}

// SetKeepAwake persists the keep-awake choice and applies it immediately.
func (b *BridgeService) SetKeepAwake(on bool) (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()

	if b.KeepAwake == nil {
		return MobileStatusResponse{}, errors.New("keeping this machine awake is only supported on macOS")
	}
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil && !os.IsNotExist(err) {
		return MobileStatusResponse{}, err
	}
	previous := st
	st.KeepAwake = on
	if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
		return MobileStatusResponse{}, err
	}
	if err := b.applyKeepAwakeLocked(on, st.KeepAwakeLid); err != nil {
		return MobileStatusResponse{}, errors.Join(err, mobilebridge.Save(b.ConfigPath, previous))
	}
	return b.Status(), nil
}

// SetKeepAwakeLid is desktop-local like the existing mobile control endpoint.
// Older requests omit lidClosed and retain the separately saved lid preference.
func (b *BridgeService) SetKeepAwakeLid(on, lidClosed bool) (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	if b.KeepAwake == nil {
		return MobileStatusResponse{}, errors.New("keeping this machine awake is only supported on macOS")
	}
	if lidClosed {
		supported, _, reason := b.KeepAwake.LidStatus()
		if !supported {
			if reason == "isolated_data_dir" {
				return MobileStatusResponse{}, errors.New("closed-lid wakefulness is disabled for custom or isolated AO_DATA_DIR directories; use the default ~/.ao/data directory to enable it")
			}
			return MobileStatusResponse{}, errors.New("closed-lid wakefulness requires a supported Apple Silicon MacBook (macOS 13–27) and the desktop helper")
		}
	}
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil && !os.IsNotExist(err) {
		return MobileStatusResponse{}, err
	}
	// Register before committing a new opt-in; failure preserves both preferences.
	if lidClosed && !st.KeepAwakeLid {
		if err := b.KeepAwake.ConfigureLid(false, true); err != nil {
			return MobileStatusResponse{}, err
		}
	}
	previous := st
	st.KeepAwake, st.KeepAwakeLid = on, lidClosed
	if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
		return MobileStatusResponse{}, err
	}
	if err := b.applyKeepAwakeLocked(on, st.KeepAwakeLid); err != nil {
		return MobileStatusResponse{}, errors.Join(err, mobilebridge.Save(b.ConfigPath, previous))
	}
	return b.Status(), nil
}

// SetSecurePairing turns TLS-over-Tailscale pairing on or off, persisting the
// choice. Turning it on applies the proxy immediately when the bridge is
// already running; turning it off tears down only a proxy this bridge owns.
func (b *BridgeService) SetSecurePairing(on bool) (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()

	st, _ := mobilebridge.Load(b.ConfigPath)
	if on && st.LoopbackOnly {
		return MobileStatusResponse{}, errors.New("tailscale secure pairing is unavailable in tunnel-only mode")
	}
	if !on && st.UseTailscale {
		return MobileStatusResponse{}, errors.New("this computer is reached only through Tailscale; turn off Use Tailscale instead")
	}
	ownedServe := st.SecurePairing || st.ServeCleanupPending
	st.SecurePairing = on
	if on {
		st.ServeCleanupPending = false
	} else if ownedServe {
		st.ServeCleanupPending = true
	}
	if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
		return MobileStatusResponse{}, err
	}
	b.setServeError(nil)
	if on {
		if b.LAN.Running() {
			b.setServeError(b.applyServe(&st, b.LAN.BoundPort()))
		}
	} else if ownedServe {
		// Persist pending cleanup before touching the node-global Serve route:
		// a crash or failed clear must not make tunnel-only setup trust this port.
		err := b.clearServe(&st)
		b.setServeError(err)
		if err == nil && st.ServeCleanupPending {
			st.ServeCleanupPending = false
			if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
				return MobileStatusResponse{}, err
			}
		}
	}
	return b.Status(), nil
}

// enableWithPasswordLocked performs an enable or password rotation while the
// caller owns transitionMu.
func (b *BridgeService) enableWithPasswordLocked(pw string, noPublicTunnel, loopbackOnly bool) (MobileStatusResponse, error) {
	// Snapshot state so we can roll back the in-memory side effects (armed hash,
	// running listener) if we fail before durable state is written. Otherwise a
	// failed enable would leave a LAN listener open on 0.0.0.0 with the new
	// password while persisted state/UI still say the bridge is off.
	prevHash := b.LAN.PasswordHash()
	wasRunning := b.LAN.Running()
	prevSt, _ := mobilebridge.Load(b.ConfigPath)
	if b.LocalOnly {
		prevSt = prevSt.WithOnlyTailscale()
	}

	retired := prevSt.RetiredPasswordHash
	rotating := prevSt.Password != "" && prevSt.Password != pw
	if rotating {
		var err error
		retired, err = mobilebridge.HashRetiredPassword(prevSt.Password)
		if err != nil {
			return MobileStatusResponse{}, err
		}
	}
	if wasRunning {
		b.pairingMu.Lock()
		defer b.pairingMu.Unlock()
	} else {
		b.setPairingPaused(true)
		defer b.setPairingPaused(false)
	}
	b.applyPasswordLogin(prevSt)

	// A fresh listener must be armed before binding. For an already-running
	// listener, wait until persistence succeeds before rotating the hash: a
	// failed save must not disconnect currently authenticated clients.
	nextHash := mobilebridge.HashPassword(pw)
	if !wasRunning {
		b.LAN.SetPasswordHash(nextHash)
	}
	start := b.LAN.Start
	if loopbackOnly || prevSt.TailscaleOnly {
		start = b.LAN.StartLoopback
	}
	port, err := start(b.DefaultPort)
	if err != nil {
		if !wasRunning {
			b.LAN.SetPasswordHash(prevHash) // Start failed: undo the hash swap.
		}
		return MobileStatusResponse{}, err
	}
	// Preserve the persisted SecurePairing and KeepAwake flags while selecting
	// whether this enable is allowed to start a managed public tunnel.
	accountTokenHash := prevSt.AccountTokenHash
	accountToken := prevSt.AccountToken
	accountTokenOwner := prevSt.AccountTokenOwner
	if rotating {
		// Password rotation is the user's credential-revocation action. A
		// previously synced account token must not bypass it.
		accountTokenHash = ""
		accountToken = ""
		accountTokenOwner = ""
	}
	nextSt := mobilebridge.State{Enabled: true, Password: pw, LastPort: port, RetiredPasswordHash: retired, AccountTokenHash: accountTokenHash, AccountToken: accountToken, AccountTokenOwner: accountTokenOwner, RequireDeviceCredentials: prevSt.RequireDeviceCredentials, ViewOnly: prevSt.ViewOnly, SecurePairing: prevSt.SecurePairing, ServeCleanupPending: prevSt.ServeCleanupPending, ServePort: prevSt.ServePort, KeepAwake: prevSt.KeepAwake, KeepAwakeLid: prevSt.KeepAwakeLid, BrowserRemoteAccess: prevSt.BrowserRemoteAccess, NoPublicTunnel: noPublicTunnel || prevSt.UseTailscale, UseTailscale: prevSt.UseTailscale, TailscaleOnly: prevSt.TailscaleOnly, LoopbackOnly: loopbackOnly}
	if err := mobilebridge.Save(b.ConfigPath, nextSt); err != nil {
		// Persist failed after the listener came up. A running listener still
		// serves the old hash; a fresh enable must tear the listener back down.
		if !wasRunning {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = b.LAN.Stop(ctx)
			b.LAN.SetPasswordHash(prevHash)
		}
		return MobileStatusResponse{}, err
	}
	// Revoke only after the new password is saved, so a failed rotation keeps every device.
	var revokeErr error
	if prevSt.Password != "" && prevSt.Password != pw {
		revokeErr = b.revokeAllDevices()
	}
	if wasRunning {
		b.LAN.SetPasswordHash(nextHash)
	}
	if accountTokenHash != prevSt.AccountTokenHash {
		if setter, ok := b.LAN.(interface{ SetAccountTokenHash(string) }); ok {
			setter.SetAccountTokenHash(accountTokenHash)
		}
		b.nudgeTunnel() // the new password revoked the account link
	}
	// Re-point the proxy at the port Start actually bound. This runs on every
	// listener start driven through this method — enable and password rotation
	// both funnel through here — which is what keeps the proxy off a dead port
	// after an ephemeral fallback. A daemon restart does NOT go through this
	// method (it has no password to rotate); see RestoreOnBoot, which mirrors
	// this same post-Start apply. A failure is recorded, never fatal: the
	// bridge stays up in plaintext mode and Status reports serve_failed.
	b.startConnectorsLocked(port, nextSt)
	if revokeErr != nil {
		return MobileStatusResponse{}, errors.Errorf("the password changed, but device tokens were not revoked: %w", revokeErr)
	}
	return b.Status(), nil
}

// startConnectorsLocked is the shared post-Start step for fresh enables,
// password rotations, and boot restoration. The caller owns transitionMu.
func (b *BridgeService) startConnectorsLocked(port int, st mobilebridge.State) {
	b.setServeError(nil)
	if st.UseTailscale || (st.SecurePairing && !st.LoopbackOnly) {
		if err := b.applyServe(&st, port); err != nil || !st.UseTailscale {
			b.setServeError(err)
		} else {
			go b.verifyTailnet(b.setServeError(errTailnetChecking))
		}
	}
	// Point the connector at the port Start actually bound, not DefaultPort:
	// Start falls back to an ephemeral port when the default is taken, and a
	// connector aimed at the wrong port tunnels nothing. Start is idempotent
	// and returns immediately — the connector needs tens of seconds to become
	// advertisable, and Status reports that progress meanwhile.
	// Resolve here rather than only at boot: this is the moment a connector
	// installed since then should start being used.
	if !st.NoPublicTunnel {
		if t := b.ensureTunnel(); t != nil {
			t.Start(port)
		}
	}
}

// RestoreOnBoot re-arms the LAN listener from persisted state across a daemon
// restart, reusing the existing password (no rotation — an already-paired
// phone keeps working) and re-applying the secure-pairing proxy against the
// port Start actually bound, never the persisted LastPort. That distinction is
// the entire point of this method: Start falls back to an ephemeral port when
// LastPort is taken (e.g. by another AO instance), and a `tailscale serve`
// config pinned to a stale port would proxy the tailnet at this machine's
// hostname to whatever now holds that port. A failure to apply is recorded in
// serveErr, never returned. Saved wake ownership is restored separately from
// listener availability. The caller treats restoration as best-effort.
func (b *BridgeService) RestoreOnBoot(state mobilebridge.State) error {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	b.pairingMu.Lock()
	defer b.pairingMu.Unlock()

	// Restore wake ownership even with mobile disabled or a failed listener bind.
	// This path must not start listeners, connectors, or rotate credentials.
	wakeErr := b.applyKeepAwakeLocked(state.KeepAwake, state.KeepAwakeLid)
	if !state.Enabled {
		return wakeErr
	}

	prevHash := b.LAN.PasswordHash()
	accountSetter, hasAccountSetter := b.LAN.(interface {
		SetAccountTokenHash(string)
		AccountTokenHash() string
	})
	previousAccountHash := ""
	if hasAccountSetter {
		previousAccountHash = accountSetter.AccountTokenHash()
	}
	if state.RetiredPasswordHash != "" {
		b.LAN.SetPasswordHash(state.RetiredPasswordHash)
	}
	b.LAN.SetPasswordHash(mobilebridge.HashPassword(state.Password))
	if setter, ok := b.LAN.(interface{ SetAccountTokenHash(string) }); ok {
		setter.SetAccountTokenHash(state.AccountTokenHash)
	}
	b.applyPasswordLogin(state)
	start := b.LAN.Start
	if state.BindsLoopback() {
		start = b.LAN.StartLoopback
	}
	port, err := start(state.LastPort)
	if err != nil {
		b.LAN.SetPasswordHash(prevHash)
		if hasAccountSetter {
			accountSetter.SetAccountTokenHash(previousAccountHash)
		}
		return errors.Join(err, wakeErr)
	}
	b.startConnectorsLocked(port, state)
	return wakeErr
}

// hostPublicKey is the machine's host key for the listing, or empty when it
// cannot be read: the listing then has none, and the machine's requests keep
// working with the digest alone.
func (b *BridgeService) hostPublicKey() string {
	key, err := mobilebridge.HostPublicKey(b.ConfigPath)
	if err != nil {
		return ""
	}
	return key
}

// IssueAccountToken returns the existing credential for a retry by the same
// account, or replaces it after the caller proves the original pairing
// password while linking a different account.
func (b *BridgeService) IssueAccountToken(password, accountID string) (RemoteHostAccountTokenResponse, error) {
	return b.issueAccountToken(password, false, accountID)
}

// IssueAccountTokenForDevice issues the account token to a device holding its own token.
func (b *BridgeService) IssueAccountTokenForDevice(accountID string) (RemoteHostAccountTokenResponse, error) {
	return b.issueAccountToken("", true, accountID)
}

func (b *BridgeService) issueAccountToken(password string, device bool, accountID string) (RemoteHostAccountTokenResponse, error) {
	if b.LocalOnly {
		return RemoteHostAccountTokenResponse{}, errLocalOnly
	}
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	state, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return RemoteHostAccountTokenResponse{}, err
	}
	if !state.Enabled {
		return RemoteHostAccountTokenResponse{}, errors.New("connection password required")
	}
	// A current account token is already the desired credential. Returning it
	// makes retries safe even when the cloud registration request was lost.
	validAccount := state.AccountToken != "" && mobilebridge.TokenMatches(state.AccountTokenHash, state.AccountToken)
	if validAccount && subtle.ConstantTimeCompare([]byte(state.AccountToken), []byte(password)) == 1 {
		return RemoteHostAccountTokenResponse{HostID: b.HostID, Token: state.AccountToken, HostKey: b.hostPublicKey()}, nil
	}
	if !device && !mobilebridge.PasswordMatches(mobilebridge.HashPassword(state.Password), password) {
		return RemoteHostAccountTokenResponse{}, errors.New("connection password required")
	}
	accountID = strings.TrimSpace(accountID)
	if len(accountID) > 256 {
		accountID = ""
	}
	// A pairing-password retry from the same signed-in account reuses the
	// durable token. A different account intentionally rotates it.
	if accountID != "" && accountID == state.AccountTokenOwner && validAccount {
		return RemoteHostAccountTokenResponse{HostID: b.HostID, Token: state.AccountToken, HostKey: b.hostPublicKey()}, nil
	}
	setter, ok := b.LAN.(interface{ SetAccountTokenHash(string) })
	if !ok {
		return RemoteHostAccountTokenResponse{}, errors.New("account pairing is unavailable")
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return RemoteHostAccountTokenResponse{}, err
	}
	token := hex.EncodeToString(secret)
	state.AccountTokenHash = mobilebridge.HashToken(token)
	state.AccountToken = token
	state.AccountTokenOwner = accountID
	if err := mobilebridge.Save(b.ConfigPath, state); err != nil {
		return RemoteHostAccountTokenResponse{}, err
	}
	setter.SetAccountTokenHash(state.AccountTokenHash)
	// The connector asks AO Cloud now, so a machine another account took
	// leaves the old account's tunnel. The device that asked lists the new
	// token only after this returns; until then the connector reads AO
	// Cloud's refusal as a link on its way and keeps serving.
	b.nudgeTunnel()
	return RemoteHostAccountTokenResponse{HostID: b.HostID, Token: token, HostKey: b.hostPublicKey()}, nil
}

var (
	errRemoteAccessOff        = errors.New("remote access is off; turn it on before pairing a device")
	errLocalOnly              = errors.New("this computer is reached only through Tailscale while Local only is on")
	errPairingPasswordChanged = errors.New("the pairing password is no longer accepted; use a new pairing code")
	errPairingCodeUsed        = errors.New("the pairing code is used or expired; make a new one")
)

func (b *BridgeService) applyPasswordLogin(st mobilebridge.State) {
	if setter, ok := b.LAN.(interface{ SetPasswordLoginDisabled(bool) }); ok {
		setter.SetPasswordLoginDisabled(st.RequireDeviceCredentials)
	}
	if setter, ok := b.LAN.(interface{ SetViewOnly(bool) }); ok {
		setter.SetViewOnly(st.ViewOnly)
	}
}

func (b *BridgeService) revokeAllDevices() error {
	if b.Codes != nil {
		b.Codes.Clear()
	}
	if b.Devices != nil {
		devices := b.Devices.List()
		if err := b.Devices.RevokeAll(); err != nil {
			return err
		}
		if lan, ok := b.LAN.(interface{ DisconnectCredential(string) }); ok {
			for _, device := range devices {
				lan.DisconnectCredential(device.TokenHash)
			}
		}
	}
	// Best effort: access is already revoked.
	if b.PushDevices != nil {
		for _, device := range b.PushDevices.List() {
			_ = b.PushDevices.Delete(device.InstallID)
		}
	}
	return nil
}

func (b *BridgeService) setPairingPaused(paused bool) {
	b.pairingMu.Lock()
	defer b.pairingMu.Unlock()
	b.pairingPaused = paused
}

func (b *BridgeService) pairingStateLocked() (mobilebridge.State, error) {
	if b.pairingPaused || !b.LAN.Running() {
		return mobilebridge.State{}, errRemoteAccessOff
	}
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return mobilebridge.State{}, err
	}
	if !st.Enabled {
		return mobilebridge.State{}, errRemoteAccessOff
	}
	return st, nil
}

// NewPairingCode makes a one-time code for a new device.
func (b *BridgeService) NewPairingCode() (PairingCodeResponse, error) {
	if b.Codes == nil || b.Devices == nil {
		return PairingCodeResponse{}, errors.New("device pairing is unavailable")
	}
	b.pairingMu.Lock()
	defer b.pairingMu.Unlock()
	if _, err := b.pairingStateLocked(); err != nil {
		return PairingCodeResponse{}, err
	}
	code, expiresAt, err := b.Codes.Issue()
	if err != nil {
		return PairingCodeResponse{}, err
	}
	return PairingCodeResponse{Code: code, ExpiresAt: expiresAt.UTC()}, nil
}

// PairDevice gives a device its own token.
func (b *BridgeService) PairDevice(ctx context.Context, kind requestscope.CredentialKind, secret, name, platform string) (PairDeviceResponse, error) {
	if b.Codes == nil || b.Devices == nil {
		return PairDeviceResponse{}, errors.New("device pairing is unavailable")
	}
	b.pairingMu.Lock()
	defer b.pairingMu.Unlock()
	st, err := b.pairingStateLocked()
	if err != nil {
		return PairDeviceResponse{}, err
	}
	if err := ctx.Err(); err != nil {
		return PairDeviceResponse{}, err
	}
	switch kind {
	case requestscope.CredentialPairingCode:
		if !b.Codes.Consume(secret) {
			return PairDeviceResponse{}, errPairingCodeUsed
		}
	case requestscope.CredentialPassword:
		if st.RequireDeviceCredentials || !mobilebridge.PasswordMatches(b.LAN.PasswordHash(), secret) {
			return PairDeviceResponse{}, errPairingPasswordChanged
		}
	default:
		return PairDeviceResponse{}, errPairingCodeUsed
	}
	device, token, err := b.Devices.Issue(name, platform, time.Now())
	if err != nil {
		return PairDeviceResponse{}, err
	}
	return PairDeviceResponse{HostID: b.HostID, DeviceID: device.ID, Token: token, Credential: string(kind)}, nil
}

// SetRequireDeviceCredentials turns the pairing password off or on.
func (b *BridgeService) SetRequireDeviceCredentials(on bool) (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	b.pairingMu.Lock()
	defer b.pairingMu.Unlock()
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return MobileStatusResponse{}, err
	}
	if st.RequireDeviceCredentials != on {
		st.RequireDeviceCredentials = on
		if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
			return MobileStatusResponse{}, err
		}
	}
	b.applyPasswordLogin(st)
	return b.Status(), nil
}

// SetViewOnly gives the account's devices view only or full access.
func (b *BridgeService) SetViewOnly(on bool) (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return MobileStatusResponse{}, err
	}
	if st.ViewOnly != on {
		st.ViewOnly = on
		if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
			return MobileStatusResponse{}, err
		}
	}
	b.applyPasswordLogin(st)
	return b.Status(), nil
}

// AccessDevices lists the devices that hold their own token.
func (b *BridgeService) AccessDevices() []mobilebridge.AccessDevice {
	if b.Devices == nil {
		return nil
	}
	return b.Devices.List()
}

// ConnectedCredentials returns the digest of each credential with an open connection.
func (b *BridgeService) ConnectedCredentials() map[string]bool {
	if lan, ok := b.LAN.(interface{ ConnectedCredentials() map[string]bool }); ok {
		return lan.ConnectedCredentials()
	}
	return map[string]bool{}
}

// AccountDevices returns the account token's SHA-256, empty when unlinked, and its last use.
func (b *BridgeService) AccountDevices() (tokenHash string, lastUsed time.Time) {
	st, _ := mobilebridge.Load(b.ConfigPath)
	if st.AccountTokenHash == "" || b.Devices == nil {
		return st.AccountTokenHash, time.Time{}
	}
	return st.AccountTokenHash, b.Devices.SharedLastUsed(mobilebridge.SharedAccount)
}

// RevokeDevice revokes a device and returns its push install ID.
func (b *BridgeService) RevokeDevice(id string) (installID string, found bool, err error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	b.pairingMu.Lock()
	defer b.pairingMu.Unlock()
	if b.Devices == nil || !b.Devices.Has(id) {
		return "", false, nil
	}
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return "", true, err
	}
	if st.Password != "" {
		pw, err := mobilebridge.GeneratePassword()
		if err != nil {
			return "", true, err
		}
		st.RetiredPasswordHash, err = mobilebridge.HashRetiredPassword(st.Password)
		if err != nil {
			return "", true, err
		}
		st.Password = pw
		if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
			return "", true, err
		}
		hash := mobilebridge.HashPassword(pw)
		if lan, ok := b.LAN.(interface{ SetPairingPasswordHash(string) }); ok {
			lan.SetPairingPasswordHash(hash)
		} else {
			b.LAN.SetPasswordHash(hash)
		}
	}
	device, found, err := b.Devices.Revoke(id)
	if err != nil || !found {
		return "", found, err
	}
	if lan, ok := b.LAN.(interface{ DisconnectCredential(string) }); ok {
		lan.DisconnectCredential(device.TokenHash)
	}
	return device.InstallID, true, nil
}

// UnlinkAccount revokes the account token, cutting off every account device.
func (b *BridgeService) UnlinkAccount() error {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return err
	}
	if st.AccountTokenHash == "" {
		return nil
	}
	st.AccountTokenHash, st.AccountToken, st.AccountTokenOwner = "", "", ""
	if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
		return err
	}
	if setter, ok := b.LAN.(interface{ SetAccountTokenHash(string) }); ok {
		setter.SetAccountTokenHash("")
	}
	b.nudgeTunnel()
	return nil
}

// nudgeTunnel has a running connector ask AO Cloud for its address now: the
// account link it serves changed.
func (b *BridgeService) nudgeTunnel() {
	if n, ok := b.tunnel().(interface{ Nudge() }); ok {
		n.Nudge()
	}
}

// Enable generates a fresh password and starts the LAN listener. If it is
// already running, the password changes only after the new state is saved.
func (b *BridgeService) Enable() (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	st, _ := mobilebridge.Load(b.ConfigPath)
	if st.LoopbackOnly && b.LAN.Running() {
		return MobileStatusResponse{}, errors.New("disable the loopback-only listener before enabling LAN access")
	}

	pw, err := mobilebridge.GeneratePassword()
	if err != nil {
		return MobileStatusResponse{}, err
	}
	return b.enableWithPasswordLocked(pw, false, false)
}

// EnableLANOnly opts into the existing authenticated listener without
// publishing it through the managed public tunnel. An already-running bridge
// keeps its password so paired clients are not dropped.
func (b *BridgeService) EnableLANOnly() (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()

	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return MobileStatusResponse{}, err
	}
	if st.LoopbackOnly && b.LAN.Running() {
		return MobileStatusResponse{}, errors.New("disable the loopback-only listener before enabling LAN access")
	}
	if st.TailscaleOnly {
		return MobileStatusResponse{}, errors.New("this computer is reached only through Tailscale; turn off Use Tailscale in Settings → Mobile before LAN setup")
	}
	// A connector may still be running even if the listener went down. Stop it
	// before any attempt to re-arm the private listener.
	if t := b.tunnel(); t != nil {
		t.Stop()
	}
	if st.Enabled && b.LAN.Running() {
		if !st.NoPublicTunnel {
			st.NoPublicTunnel = true
			if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
				return MobileStatusResponse{}, err
			}
		}
		return b.Status(), nil
	}
	pw, err := mobilebridge.GeneratePassword()
	if err != nil {
		return MobileStatusResponse{}, err
	}
	return b.enableWithPasswordLocked(pw, true, false)
}

// EnableTunnelOnly is for a headless host reached solely through a local
// connector. Repeating it preserves the password; an existing LAN listener
// must be disabled explicitly rather than silently claimed as private.
func (b *BridgeService) EnableTunnelOnly() (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return MobileStatusResponse{}, err
	}
	if st.UseTailscale {
		return MobileStatusResponse{}, errors.New("this computer is reached only through Tailscale; turn off Use Tailscale in Settings → Mobile before tunnel-only setup")
	}
	if b.LAN.Running() {
		if !st.LoopbackOnly {
			return MobileStatusResponse{}, errors.New("listener already exposed on LAN; run `ao remote off` before tunnel-only setup")
		}
		if _, err := b.LAN.StartLoopback(b.LAN.BoundPort()); err != nil {
			return MobileStatusResponse{}, err
		}
		if st.NoPublicTunnel {
			st.NoPublicTunnel = false
			if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
				return MobileStatusResponse{}, err
			}
		}
		if t := b.ensureTunnel(); t != nil {
			t.Start(b.LAN.BoundPort())
		}
		return b.Status(), nil
	}
	if st.ServeCleanupPending || (st.Enabled && st.SecurePairing) {
		return MobileStatusResponse{}, errors.New("tailscale Serve may still be active; inspect it and run `ao remote off` before tunnel-only setup")
	}
	if st.SecurePairing {
		// Disable already cleared AO's route. Forget only the saved preference;
		// another user may now own the node-global Serve address.
		st.SecurePairing = false
		if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
			return MobileStatusResponse{}, err
		}
	}
	pw, err := mobilebridge.GeneratePassword()
	if err != nil {
		return MobileStatusResponse{}, err
	}
	return b.enableWithPasswordLocked(pw, false, true)
}

// StartRemoteAccess looks for a connector again and starts it against the port
// already bound, without touching the connection password.
//
// Exists because the obvious alternative is wrong: re-enabling would make the
// daemon re-resolve, but Enable mints a fresh password, so installing
// cloudflared would silently invalidate the phone that was already paired —
// the user sets up remote access and loses the connection they were setting it
// up for.
//
// A no-op while the bridge is disabled: there is no bound port to tunnel to,
// and enabling is the user's decision to make, not a side effect of installing
// a binary.
func (b *BridgeService) StartRemoteAccess() (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	return b.startRemoteAccessLocked()
}

func (b *BridgeService) startRemoteAccessLocked() (MobileStatusResponse, error) {
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return MobileStatusResponse{}, err
	}
	if !st.Enabled || !b.LAN.Running() {
		return b.Status(), nil
	}
	if st.UseTailscale {
		b.nudgeListing()
		return b.Status(), nil
	}
	if st.NoPublicTunnel {
		st.NoPublicTunnel = false
		if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
			return MobileStatusResponse{}, err
		}
	}
	if t := b.ensureTunnel(); t != nil {
		// The desktop links this machine just before it asks for remote
		// access; a connector already running can move to the address the
		// link gave it now. Sent first: a connector Start begins asks anyway.
		b.nudgeTunnel()
		t.Start(b.LAN.BoundPort())
	}
	// A link that just reached AO Cloud may follow a refused publish; publish
	// again now so its status does not wait out the refusal backoff.
	b.nudgeListing()
	return b.Status(), nil
}

// TailscaleFailure is why Use Tailscale could not turn on: a reason the
// renderer maps to a localized message, and a detail it shows verbatim.
type TailscaleFailure struct {
	Reason string
	Detail string
}

func (f *TailscaleFailure) Error() string {
	if f.Detail == "" {
		return "tailscale: " + f.Reason
	}
	return "tailscale: " + f.Reason + ": " + f.Detail
}

func serveFailure(err error) *TailscaleFailure {
	var taken *mobilebridge.ServePortTakenError
	switch {
	case errors.As(err, &taken):
		return &TailscaleFailure{Reason: "port_in_use", Detail: taken.Holder}
	case strings.Contains(strings.ToLower(err.Error()), "access denied"):
		return &TailscaleFailure{Reason: "needs_operator"}
	}
	return &TailscaleFailure{Reason: "serve_failed", Detail: err.Error()}
}

// SetUseTailscale switches how a phone reaches this computer. On: only through
// Tailscale HTTPS, and Orchestrator's tunnel stops once the link answers. With
// the bridge off, only what needs no listener is checked before the choice is
// saved; the rest runs when the bridge starts. Off: through the tunnel again.
// A saved choice that fails its checks stays saved, so the tunnel never starts
// on its own.
func (b *BridgeService) SetUseTailscale(on bool) (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil && !os.IsNotExist(err) {
		return MobileStatusResponse{}, err
	}
	if !on {
		if b.LocalOnly {
			return MobileStatusResponse{}, errLocalOnly
		}
		if !st.UseTailscale {
			return b.Status(), nil
		}
		return b.useTunnelLocked(st)
	}
	if err := b.useTailscaleLocked(st); err != nil {
		return MobileStatusResponse{}, err
	}
	return b.Status(), nil
}

func (b *BridgeService) useTailscaleLocked(st mobilebridge.State) error {
	info := b.queryTS()
	if reason := info.Blocker(); reason != "" {
		return &TailscaleFailure{Reason: reason}
	}
	running := st.Enabled && b.LAN.Running()
	newRoute := running && !st.UseTailscale && (!st.SecurePairing || st.LoopbackOnly)
	if newRoute && !st.ServeCleanupPending {
		st.ServeCleanupPending = true
		if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
			return err
		}
	}
	if running {
		if err := b.applyServe(&st, b.LAN.BoundPort()); err != nil {
			b.setServeError(err)
			if newRoute {
				b.dropNewServeLocked(st)
			}
			return serveFailure(err)
		}
		link := "https://" + info.Name
		if err := b.probeTailscale(link); err != nil {
			failure := &TailscaleFailure{Reason: "unreachable", Detail: link}
			b.setServeError(failure)
			if newRoute {
				b.dropNewServeLocked(st)
			}
			return failure
		}
		b.setServeError(nil)
	}
	next := st
	next.UseTailscale, next.NoPublicTunnel, next.SecurePairing, next.ServeCleanupPending = true, true, true, false
	next.TailscaleOnly = st.TailscaleOnly || !st.UseTailscale
	if err := mobilebridge.Save(b.ConfigPath, next); err != nil {
		if newRoute {
			b.dropNewServeLocked(st)
		}
		return err
	}
	if t := b.tunnel(); t != nil {
		t.Stop()
	}
	if running && st.BindsLoopback() != next.BindsLoopback() {
		return b.rebindLocked(next)
	}
	return nil
}

func (b *BridgeService) rebindLocked(st mobilebridge.State) error {
	was := b.LAN.BoundPort()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := b.LAN.Stop(ctx); err != nil && b.LAN.Running() {
		return err
	}
	start := b.LAN.Start
	if st.BindsLoopback() {
		start = b.LAN.StartLoopback
	}
	port, err := start(was)
	if err != nil || port == was || !st.SecurePairing {
		return err
	}
	err = b.applyServe(&st, port)
	b.setServeError(err)
	if err != nil && st.UseTailscale {
		return serveFailure(err)
	}
	return nil
}

func (b *BridgeService) dropNewServeLocked(st mobilebridge.State) {
	if err := b.clearServe(&st); err != nil {
		b.setServeError(err)
		return
	}
	st.ServeCleanupPending = false
	_ = mobilebridge.Save(b.ConfigPath, st)
}

func (b *BridgeService) useTunnelLocked(st mobilebridge.State) (MobileStatusResponse, error) {
	clearRoute := st.UseTailscale && st.LoopbackOnly
	opensLAN := st.TailscaleOnly && !st.LoopbackOnly && b.LAN.Running()
	st.UseTailscale, st.TailscaleOnly, st.NoPublicTunnel = false, false, false
	if clearRoute {
		st.SecurePairing, st.ServeCleanupPending = false, true
	}
	if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
		return MobileStatusResponse{}, err
	}
	if clearRoute {
		err := b.clearServe(&st)
		b.setServeError(err)
		if err == nil {
			st.ServeCleanupPending = false
			if err := mobilebridge.Save(b.ConfigPath, st); err != nil {
				return MobileStatusResponse{}, err
			}
		}
	}
	if opensLAN {
		if err := b.rebindLocked(st); err != nil {
			return MobileStatusResponse{}, err
		}
	}
	return b.startRemoteAccessLocked()
}

func (b *BridgeService) probeTailscale(link string) error {
	if b.ProbeTailscale != nil {
		return b.ProbeTailscale(link)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 5 * time.Second}
	for {
		err := probeIdentity(ctx, client, link, b.HostID)
		if err == nil || ctx.Err() != nil {
			return err
		}
		time.Sleep(time.Second)
	}
}

func probeIdentity(ctx context.Context, client *http.Client, link, hostID string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, link+"/api/v1/identity", http.NoBody)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if hostID == "" {
		return nil
	}
	var identity IdentityResponse
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&identity) != nil || identity.HostID != hostID {
		return errors.Errorf("%s did not answer as this computer (%s)", link, resp.Status)
	}
	return nil
}

// ConnectorInstalled starts the connector once a cloudflared AO downloaded by
// itself has landed, so remote access comes up without the user clicking
// anything. It only finishes what the bridge already wanted: nothing while the
// bridge is off or LAN-only, and the password is left alone.
func (b *BridgeService) ConnectorInstalled() {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()

	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil || !st.Enabled || st.NoPublicTunnel || !b.LAN.Running() {
		return
	}
	if t := b.ensureTunnel(); t != nil {
		t.Start(b.LAN.BoundPort())
	}
}

// Regenerate rotates the pairing password, which revokes every device and unlinks the account.
func (b *BridgeService) Regenerate() (MobileStatusResponse, error) {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()

	pw, err := mobilebridge.GeneratePassword()
	if err != nil {
		return MobileStatusResponse{}, err
	}
	st, err := mobilebridge.Load(b.ConfigPath)
	if err != nil {
		return MobileStatusResponse{}, err
	}
	return b.enableWithPasswordLocked(pw, st.NoPublicTunnel, st.LoopbackOnly) // rotate → drops current phone (new hash)
}

// Disable stops the LAN listener and persists the disabled state.
func (b *BridgeService) Disable() error {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()
	b.setPairingPaused(true)
	defer b.setPairingPaused(false)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Stop the connector first. Leaving it up after the user turned Connect
	// Mobile off would keep the machine reachable from the internet while the
	// UI says it is not.
	if t := b.tunnel(); t != nil {
		t.Stop()
	}
	// The independent wake choice remains active until explicitly turned off.
	stopErr := b.LAN.Stop(ctx)
	if stopErr != nil && b.LAN.Running() {
		return stopErr
	}
	// Forced cleanup can finish after the graceful-shutdown deadline. Persist
	// the disabled preference once stopped, while still returning that error.
	st, _ := mobilebridge.Load(b.ConfigPath)
	// Only touch the tailnet proxy when this bridge actually installed one.
	// `tailscale serve --https=443 off` is node-global state: clearing it
	// unconditionally would destroy a serve route the user configured for
	// themselves, or one owned by another AO instance, for someone who never
	// enabled secure pairing at all.
	if st.SecurePairing || st.ServeCleanupPending {
		st.ServeCleanupPending = b.clearServe(&st) != nil
	}
	st.Enabled = false
	return errors.Join(stopErr, mobilebridge.Save(b.ConfigPath, st))
}

// ShutdownTunnel stops the managed connector on the way out.
//
// The same reasoning as ShutdownServe: a cloudflared process outlives this
// daemon, so leaving it running would keep a public hostname resolving to a
// port that no longer has the authenticated LAN listener behind it. Reaping on
// the next boot recovers from a crash, but a clean quit should not depend on
// it — until the user happens to reopen the app the process keeps running and
// the hostname stays registered.
//
// Deliberately not touching persisted state: the bridge stays enabled, so boot
// restore brings the connector back on the next start. This ends the process,
// not the user's preference.
func (b *BridgeService) ShutdownTunnel() {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()

	t := b.tunnel()
	if t == nil {
		return // Remote access is optional; nothing to stop without cloudflared.
	}
	t.Stop()
}

// ShutdownKeepAwake releases the sleep assertion on the way out. caffeinate
// also exits on its own when the daemon does (-w), so this only makes a clean
// quit release it without waiting on that. The preference stays set.
func (b *BridgeService) ShutdownKeepAwake() {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()

	if b.KeepAwake != nil {
		b.KeepAwake.Stop()
	}
}

// ShutdownServe removes the tailnet proxy this bridge installed, for use on
// daemon shutdown. `tailscale serve --bg` state lives in tailscaled and
// outlives AO, so without this the tailnet keeps routing to a local port that
// no longer has the authenticated LAN listener behind it — and any other
// process that later binds that port would be published to the tailnet in its
// place. The persisted SecurePairing preference is deliberately left set, so
// RestoreOnBoot re-applies the proxy against the next bound port.
func (b *BridgeService) ShutdownServe() {
	b.transitionMu.Lock()
	defer b.transitionMu.Unlock()

	st, _ := mobilebridge.Load(b.ConfigPath)
	if !st.Enabled || (!st.SecurePairing && !st.ServeCleanupPending) {
		return
	}
	if b.clearServe(&st) == nil {
		_ = mobilebridge.Save(b.ConfigPath, st)
	}
}
