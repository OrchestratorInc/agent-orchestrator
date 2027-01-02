package httpd

import (
	"cmp"
	"context"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
)

// authState keeps previously valid hashes so a client retrying an old password
// after rotation cannot lock out a newly paired client behind the same address.
type authState struct {
	hashes atomic.Pointer[authHashes]
	// Set once before the listener starts. Nil accepts only the shared credentials.
	devices *mobilebridge.AccessDevices
	codes   *mobilebridge.PairingCodes
	agents  *access.Registry
	// passwordOff makes the listener refuse the pairing password.
	passwordOff atomic.Bool
	viewOnly    atomic.Bool
}
type authHashes struct {
	current  string
	account  string
	unlinked string
	retired  []string
}

// maxRetiredHashes bounds how many rotated passwords stay exempt from lockout.
const maxRetiredHashes = 8

func (a *authState) setHash(h string) {
	for {
		previous := a.hashes.Load()
		if previous != nil && previous.current == h {
			return
		}
		next := &authHashes{current: h}
		if previous != nil {
			next.account = previous.account
			next.unlinked = previous.unlinked
			next.retired = append(next.retired, previous.retired...)
			if previous.current != "" {
				next.retired = append(next.retired, previous.current)
			}
			if len(next.retired) > maxRetiredHashes {
				next.retired = next.retired[len(next.retired)-maxRetiredHashes:]
			}
		}
		if a.hashes.CompareAndSwap(previous, next) {
			return
		}
	}
}
func (a *authState) setAccountHash(h string) {
	for {
		previous := a.hashes.Load()
		next := &authHashes{account: h}
		if previous != nil {
			next.current = previous.current
			next.retired = previous.retired
			if h == "" {
				next.unlinked = cmp.Or(previous.account, previous.unlinked)
			}
		}
		if a.hashes.CompareAndSwap(previous, next) {
			return
		}
	}
}
func (a *authState) accountHash() string {
	if hashes := a.hashes.Load(); hashes != nil {
		return hashes.account
	}
	return ""
}
func (a *authState) currentHash() string {
	if hashes := a.hashes.Load(); hashes != nil {
		return hashes.current
	}
	return ""
}

// authenticate returns the credential tok matches. A pairing code counts only on
// the pairing route. passwordRefused means tok is the password while it is off.
func (a *authState) authenticate(tok string, pairing bool) (credential requestscope.Credential, ok, passwordRefused bool) {
	if mobilebridge.PasswordMatches(a.currentHash(), tok) {
		if a.passwordOff.Load() {
			return requestscope.Credential{}, false, true
		}
		return requestscope.Credential{Kind: requestscope.CredentialPassword}, true, false
	}
	if mobilebridge.PasswordMatches(a.accountHash(), tok) {
		return requestscope.Credential{Kind: requestscope.CredentialAccount}, true, false
	}
	if a.devices != nil {
		if device, found := a.devices.Match(tok); found {
			return requestscope.Credential{Kind: requestscope.CredentialDevice, DeviceID: device.ID}, true, false
		}
	}
	if pairing && a.codes != nil && a.codes.Valid(tok) {
		return requestscope.Credential{Kind: requestscope.CredentialPairingCode}, true, false
	}
	if token, found := a.agents.Match(tok, time.Now()); found {
		return requestscope.Credential{Kind: requestscope.CredentialAgent, TokenID: token.ID}, true, false
	}
	return requestscope.Credential{}, false, false
}

func (a *authState) noteUse(credential requestscope.Credential, now time.Time) {
	if credential.Kind == requestscope.CredentialAgent {
		a.agents.Touch(credential.TokenID, now)
		return
	}
	if a.devices == nil {
		return
	}
	switch credential.Kind {
	case requestscope.CredentialDevice:
		a.devices.Touch(credential.DeviceID, now)
	case requestscope.CredentialPassword:
		a.devices.TouchShared(mobilebridge.SharedPassword, now)
	case requestscope.CredentialAccount:
		a.devices.TouchShared(mobilebridge.SharedAccount, now)
	case requestscope.CredentialPairingCode:
	}
}

func (a *authState) retiredPasswordMatches(token string) bool {
	if hashes := a.hashes.Load(); hashes != nil {
		for _, hash := range hashes.retired {
			if mobilebridge.PasswordMatches(hash, token) {
				return true
			}
		}
	}
	return false
}

func (a *authState) unlinkedAccountMatches(token string) bool {
	hashes := a.hashes.Load()
	return hashes != nil && hashes.unlinked != "" && mobilebridge.PasswordMatches(hashes.unlinked, token)
}

// lockout throttles password guessing per source address.
type lockout struct {
	mu        sync.Mutex
	now       func() time.Time
	attempts  map[string]authAttempts
	lastSweep time.Time
}

type authAttempts struct {
	fails   int
	expires time.Time
}

func newLockout(now func() time.Time) *lockout {
	return &lockout{now: now, attempts: map[string]authAttempts{}}
}

func (l *lockout) blocked(src string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	a, ok := l.attempts[src]
	if !ok {
		return false
	}
	if l.now().Before(a.expires) {
		return a.fails >= 5
	}
	delete(l.attempts, src)
	return false
}

func (l *lockout) fail(src string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if now.Sub(l.lastSweep) >= time.Minute {
		for key, a := range l.attempts {
			if !now.Before(a.expires) {
				delete(l.attempts, key)
			}
		}
		l.lastSweep = now
	}
	a := l.attempts[src]
	if !now.Before(a.expires) {
		a.fails = 0
	}
	a.fails++
	a.expires = now.Add(time.Minute)
	l.attempts[src] = a
}

func (l *lockout) reset(src string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.attempts, src)
}

func (l *lockout) resetAll() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.attempts = map[string]authAttempts{}
}

func sourceKey(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

// clientSource is the address of a request's client, which lockouts count
// failures against. Cloudflared connects from loopback, so its visitor IP
// stands in for it. A LAN client must not be able to spoof its source with this
// header.
func clientSource(r *http.Request) string {
	src := sourceKey(r)
	if ip := net.ParseIP(src); ip != nil && ip.IsLoopback() {
		if forwarded := r.Header.Values("CF-Connecting-IP"); len(forwarded) == 1 {
			if visitor := net.ParseIP(forwarded[0]); visitor != nil {
				return visitor.String()
			}
		}
	}
	return src
}

// lockoutKey groups IPv6 sources by /64, since one client usually holds a
// whole /64 and could otherwise rotate addresses past the lockout.
func lockoutKey(src string) string {
	ip := net.ParseIP(src)
	if ip == nil || ip.To4() != nil {
		return src
	}
	return ip.Mask(net.CIDRMask(64, 128)).String() + "/64"
}

func bearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if strings.HasPrefix(h, "Bearer ") {
		return strings.TrimPrefix(h, "Bearer ")
	}
	return ""
}

// authCookieName carries the connection token for a preview page's in-page
// subresource requests. See connectionToken / maybeSetPreviewAuthCookie.
const authCookieName = "ao_conn"

// previewFilesMarker is the path segment that identifies a preview-file request
// (GET /api/v1/sessions/{id}/preview/files/*). The auth cookie is both scoped to
// and honored only on this path, so it can never authenticate any other endpoint.
const previewFilesMarker = "/preview/files/"

// previewFilesCookiePath returns the cookie Path to scope the auth cookie to the
// requesting session's preview files (".../preview/files/"), or "" if the request
// is not a preview-file request. Scoping this tightly is what keeps the cookie
// from ever reaching /kill, /send, another session, or any non-preview route.
func previewFilesCookiePath(urlPath string) string {
	i := strings.Index(urlPath, previewFilesMarker)
	if i < 0 {
		return ""
	}
	return urlPath[:i+len(previewFilesMarker)]
}

// connectionToken returns the caller's connection token. It comes from the
// Authorization: Bearer header (the mobile API client and a preview page's
// top-level navigation) or, ONLY on the preview-files route, the auth cookie (a
// preview page's subresource requests — images/CSS/JS — which the WebView issues
// without our header). Restricting the cookie to the preview-files path means it
// can never authenticate any other mobile endpoint even if a client sends it.
func connectionToken(r *http.Request) string {
	if t := bearerToken(r); t != "" {
		return t
	}
	if previewFilesCookiePath(r.URL.Path) != "" {
		if c, err := r.Cookie(authCookieName); err == nil {
			return c.Value
		}
	}
	return ""
}

// maybeSetPreviewAuthCookie drops the auth cookie when a preview FILE is fetched
// with a valid token, so the WebView's follow-up subresource requests on the same
// password-protected preview route authenticate too (they never carry our
// Authorization header). The cookie is Path-scoped to this session's preview
// files only, HttpOnly, and re-sent only when it doesn't already match the token
// that just authenticated — so a normal subresource costs no Set-Cookie, but a
// cookie left over from a regenerated password is overwritten instead of being
// kept until it 401s every image/CSS/JS on the page. This runs on the LAN
// listener only; the loopback/desktop preview path never reaches authMiddleware,
// so desktop preview behavior is unchanged.
func maybeSetPreviewAuthCookie(w http.ResponseWriter, r *http.Request, tok string) {
	path := previewFilesCookiePath(r.URL.Path)
	if path == "" {
		return
	}
	if c, err := r.Cookie(authCookieName); err == nil && c.Value == tok {
		return // already current; don't re-send Set-Cookie on every subresource
	}
	//nolint:gosec // Secure is intentionally omitted: the LAN bridge is plaintext
	// http by design (ADR 0001, home-network-only), and a Secure cookie would never
	// be sent over it. The token already travels the same plain link via Bearer.
	http.SetCookie(w, &http.Cookie{
		Name:     authCookieName,
		Value:    tok,
		Path:     path,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		// No Secure: the LAN link is plain http (a TLS tunnel still sends it),
		// matching how the Bearer token already travels.
	})
}

// authMiddleware authenticates LAN requests against the current connection
// password. connected, which may be nil, is notified of the source address of
// every request that authenticates; it exists so telemetry can observe that a
// phone actually reached this desktop, and it must not block the request, since
// it runs inline on every authenticated call.
// identityProbePath is the one route the LAN listener serves without the
// connection password. The phone races several endpoints, and a private
// address is not an identity: 192.168.1.42 exists on most networks. Verifying
// which machine answered has to happen BEFORE a credential is presented, or
// the phone leaks its token to whatever device holds that address on a foreign
// network. The response carries an opaque host id and nothing else.
//
// Exact path, GET only, and checked ahead of the lockout so a phone racing
// endpoints cannot lock itself out probing. See
// docs/adr/0003-unauthenticated-identity-probe.md.
const identityProbePath = "/api/v1/identity"

// isIdentityProbe reports whether r is the exempt probe. Deliberately an exact
// match rather than a prefix, so nothing nested below the path inherits the
// exemption.
func isIdentityProbe(r *http.Request) bool {
	return r.Method == http.MethodGet && r.URL.Path == identityProbePath
}

const devicePairPath = "/api/v1/remote-host/devices"

func isDevicePairing(r *http.Request) bool {
	return r.Method == http.MethodPost && r.URL.Path == devicePairPath
}

// lanBearerContextKey is set only by the authenticated listener after a
// successful bearer check. Preview-scoped cookies never confer API authority.
type lanBearerContextKey struct{}

type lanPreviewCookieContextKey struct{}

func authenticatedLANBearer(r *http.Request) bool {
	authenticated, _ := r.Context().Value(lanBearerContextKey{}).(bool)
	return authenticated
}

func viewOnlyAllows(r *http.Request) bool {
	if _, upgrade := r.Header["Upgrade"]; upgrade {
		return r.URL.Path == lanTunnelPath || r.URL.Path == terminalMuxPath
	}
	return r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions
}

func authMiddleware(state *authState, lock *lockout, connected *mobileConnectReporter) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isIdentityProbe(r) {
				next.ServeHTTP(w, r)
				return
			}
			remoteSrc := sourceKey(r)
			src := lockoutKey(clientSource(r))
			if lock.blocked(src) {
				envelope.WriteAPIError(w, r, http.StatusTooManyRequests, "too_many_requests", "LOCKED_OUT",
					"too many failed attempts; try again shortly", nil)
				return
			}
			tok := connectionToken(r)
			conn, _ := r.Context().Value(lanConnContextKey{}).(*lanConn)
			if conn != nil {
				conn.owner.mu.Lock()
			}
			// Record auth atomically with rotation's connection close.
			credential, authenticated, passwordRefused := state.authenticate(tok, isDevicePairing(r))
			if conn != nil {
				if authenticated {
					conn.tokenHash = mobilebridge.HashPassword(tok)
				}
				conn.owner.mu.Unlock()
			}
			if authenticated {
				state.noteUse(credential, lock.now())
				if credential.Kind != requestscope.CredentialAgent {
					lock.reset(src)
					connected.report(remoteSrc)
					maybeSetPreviewAuthCookie(w, r, tok)
				}
				accepted := credential
				if state.viewOnly.Load() && credential.Kind != requestscope.CredentialAgent && credential.Kind != requestscope.CredentialPairingCode {
					if !viewOnlyAllows(r) {
						envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "VIEW_ONLY",
							"this computer gives your devices view only access; change it in its Settings to send, start or stop anything", nil)
						return
					}
					credential.ViewOnly = true
				}
				ctx := requestscope.WithCredential(r.Context(), credential)
				// A stream outlives this check, and the connection it rides on can be
				// recorded under a later request's credential, so it asks again by
				// its own token whether a retired password, account token, device or
				// agent token is still accepted. It compares what authenticate returned:
				// the view only mark is added after, and changing it closes the connection.
				pairing := isDevicePairing(r)
				ctx = requestscope.WithCredentialCheck(ctx, func() bool {
					again, ok, _ := state.authenticate(tok, pairing)
					return ok && again == accepted
				})
				if bearerToken(r) != "" {
					ctx = context.WithValue(ctx, lanBearerContextKey{}, true)
				} else {
					ctx = context.WithValue(ctx, lanPreviewCookieContextKey{}, true)
				}
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}
			if passwordRefused {
				// Not a guess, so it does not count toward the lockout.
				envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "DEVICE_CREDENTIAL_REQUIRED",
					"this host no longer accepts the pairing password; pair this device again", nil)
				return
			}
			if strings.HasPrefix(tok, access.TokenPrefix) {
				writeAgentTokenInvalid(w, r)
				return
			}
			if strings.HasPrefix(tok, mobilebridge.DeviceTokenPrefix) {
				// A removed device. The distinct code stops it falling back to the password,
				// and a 256-bit token is not a guess, so it does not count toward the lockout.
				envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "DEVICE_REVOKED",
					"this device was removed from the host; pair it again", nil)
				return
			}
			if state.unlinkedAccountMatches(tok) {
				// It was this account's credential until the computer was unlinked, so it is no guess either.
				envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "ACCOUNT_UNLINKED",
					"this computer was signed out or unlinked from your account; sign in to the Orchestrator app on it, or run `ao remote on` there", nil)
				return
			}
			// Only a presented password is a guess. A request with none (a
			// browser opening the tunnel URL, its favicon) reveals nothing, and
			// counting it locks out every device behind the visitor's IP.
			if tok != "" && !state.retiredPasswordMatches(tok) {
				lock.fail(src)
			}
			envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "BAD_PASSWORD",
				"missing or invalid connection password", nil)
		})
	}
}
