package httpd

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/systeminstall"
)

// LANManager owns the daemon's second, network-facing HTTP listener. It binds
// 0.0.0.0 only while Connect Mobile is enabled and wraps the shared router in
// authMiddleware. The loopback listener is unaffected.
type LANManager struct {
	handler     http.Handler // shared router, already auth-wrapped
	tunnel      http.Handler // lanTunnelPath, behind the same auth
	hooks       http.Handler
	loopback    http.Handler // loopbackTunnelPath, behind the same auth
	lend        http.Handler
	auth        func(http.Handler) http.Handler
	guard       func(http.Handler) http.Handler
	defaultPort int
	log         *slog.Logger
	state       *authState // shared with authMiddleware; SetPasswordHash writes through here
	lock        *lockout

	transitionMu sync.Mutex // serializes Start and Stop without blocking status reads
	mu           sync.Mutex
	srv          *http.Server
	ln           *lanListener
	cancel       context.CancelFunc
	bound        int
	bindHost     string

	daemonPort atomic.Int64
}

// NewLANManager wraps handler in the LAN control-block and authMiddleware
// (backed by the shared state) and returns a manager that can start/stop the
// network-facing listener. Most callers want NewMobileLAN, which owns the state.
func NewLANManager(handler http.Handler, state *authState, defaultPort int, log *slog.Logger, sink ports.EventSink) *LANManager {
	lock := newLockout(time.Now)
	auth := authMiddleware(state, lock, newMobileConnectReporter(sink, time.Now))
	m := &LANManager{
		handler:     lanControlBlock(auth(remoteJSONCompression(handler))),
		defaultPort: defaultPort,
		log:         loggerOrDefault(log),
		state:       state,
		lock:        lock,
		auth:        auth,
		guard:       func(h http.Handler) http.Handler { return h },
	}
	m.tunnel = auth(http.HandlerFunc(m.serveTunnel))
	m.hooks = lanControlBlock(handler)
	m.loopback = auth(http.HandlerFunc(m.serveLoopbackTunnel))
	return m
}

var (
	lanHookPath          = regexp.MustCompile(`^/hooks/[A-Za-z0-9_-]+$`)
	lanDeviceInstallPath = regexp.MustCompile(`^/api/v1/sessions/[^/]+/device/install/?$`)
)

// lanControlBlockedPrefixes are the loopback-only daemon-control route
// prefixes that must never be reachable through the LAN listener: /shutdown,
// the telemetry routes under /internal/, and the Connect Mobile control
// surface under /api/v1/mobile, developer maintenance routes under /api/v1/dev,
// host-mutating installer routes under /api/v1/system/install, desktop control
// through Cua Driver under /api/v1/computer-use (except a session's timeline
// and screenshot reads, see computerUseRead) and the switch that hands it to
// new chat sessions at /api/v1/settings/computer-use (the user's other
// computers drive it only through /api/v1/remote-computer-use, which refuses
// every call until that computer's row is on; see ADR 0009 and ADR 0011), deleting devices
// and session files under /api/v1/storage, and personal
// Codex account-management routes under /api/v1/agents/codex/accounts and
// /api/v1/agents/codex/account-switches (the harmless read-only Codex model
// routes stay reachable so mobile can pick a model). Some routes
// are gated in the shared router by localControlRequest, which trusts the
// client-supplied Host header. That header is spoofable by any LAN client. The
// LAN listener is the one thing a caller cannot spoof: it is the physical socket
// the request arrived on. So the block below is applied only to the LAN-served
// handler, outermost (wrapping authMiddleware), independent of any header.
var lanControlBlockedPrefixes = []string{
	"/api/v1/awake",
	"/shutdown",
	"/internal/",
	"/api/v1/mobile",
	"/api/v1/access/tokens",
	"/api/v1/dev",
	"/api/v1/browser",
	"/api/v1/desktop",
	"/api/v1/side-chats/launch",
	"/api/v1/system/install",
	"/api/v1/computer-use",
	"/api/v1/settings/computer-use",
	"/api/v1/settings/claude-in-chrome",
	"/api/v1/agents/codex/accounts",
	"/api/v1/agents/codex/account-switches",
	"/api/v1/agents/codex/plugins",
	"/api/v1/agents/codex/marketplaces",
	"/oauth/mcp",
	"/mcp/s",
	"/mcp/side",
	"/api/v1/connectors/import",
	"/api/v1/storage",
}

// lanControlBlock returns 404 for any request whose path is, or is nested
// under, a loopback-only control-route prefix, before it ever reaches auth or
// the shared router. It answers as if the route were never mounted at all —
// no 403/401 that would confirm the path exists.
func lanControlBlock(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isLANControlBlockedRequest(r.Method, r.URL.Path) {
			notFoundJSON(w, r)
			return
		}
		next.ServeHTTP(w, r.WithContext(requestscope.WithLAN(r.Context())))
	})
}

// A paired phone can inspect the same saved steps as the desktop. Match just
// these two GETs before the control prefix block; see ADR 0011. The shared
// folder holds calls made outside any session and is never part of a phone's
// session inspector, under any spelling Windows resolves to it ("shared.").
// This check is a fast refusal only: the service refuses
// the shared folder for LAN reads however its name is spelled.
var computerUseRead = regexp.MustCompile(`^/api/v1/computer-use/sessions/([A-Za-z0-9][A-Za-z0-9._-]{0,127})/(timeline|screenshots/[A-Za-z0-9][A-Za-z0-9._-]*[.](png|jpg|gif|webp))$`)

func isLANControlBlockedRequest(method, path string) bool {
	if isLANControlBlockedPath(path) {
		if method == http.MethodGet {
			if match := computerUseRead.FindStringSubmatch(path); len(match) > 1 && !strings.EqualFold(strings.TrimRight(match[1], "."), "shared") {
				return false
			}
		}
		return true
	}
	trimmed := strings.TrimSuffix(path, "/")
	if strings.HasPrefix(trimmed, "/api/v1/dictation/") {
		return true
	}
	if method != http.MethodPost || !strings.HasPrefix(trimmed, "/api/v1/agents/") || !strings.HasSuffix(trimmed, "/install") {
		return false
	}
	target := strings.TrimSuffix(strings.TrimPrefix(trimmed, "/api/v1/agents/"), "/install")
	return !systeminstall.IsAgentTarget(systeminstall.Target(target))
}

// isLANControlBlockedPath reports whether path matches a blocked prefix on an
// exact segment boundary: "/api/v1/mobile" blocks itself and everything
// beneath it ("/api/v1/mobile/status") but must not catch unrelated siblings
// such as "/api/v1/mobileapp".
func isLANControlBlockedPath(path string) bool {
	// A move takes a credential for another computer, so only this computer may start one.
	trimmedPath := strings.TrimSuffix(path, "/")
	if strings.HasPrefix(path, "/api/v1/sessions/") && (strings.HasSuffix(trimmedPath, "/preview/server") || strings.HasSuffix(trimmedPath, "/move")) {
		return true
	}
	// Installing on a device reads any path on this computer.
	if lanDeviceInstallPath.MatchString(path) {
		return true
	}
	if strings.HasPrefix(path, "/api/v1/projects/") && strings.HasSuffix(trimmedPath, "/move") {
		return true
	}
	for _, prefix := range lanControlBlockedPrefixes {
		trimmed := prefix
		if len(trimmed) > 1 && trimmed[len(trimmed)-1] == '/' {
			trimmed = trimmed[:len(trimmed)-1]
		}
		if path == trimmed || strings.HasPrefix(path, trimmed+"/") {
			return true
		}
	}
	return false
}

// IsLANControlBlockedRequestForTest exposes the LAN block check, the one
// lanControlBlock applies, to package-external tests so route-level invariants
// can be asserted without a live listener.
func IsLANControlBlockedRequestForTest(method, path string) bool {
	return isLANControlBlockedRequest(method, path)
}

// NewMobileLAN constructs a LANManager with its own private authState. Callers
// outside this package (the daemon) cannot construct an authState directly
// since it is unexported; this gives them a LANManager that owns one, and the
// daemon rotates the connection password exclusively via SetPasswordHash.
func NewMobileLAN(handler http.Handler, hostID string, defaultPort int, log *slog.Logger, sink ports.EventSink) *LANManager {
	guard := expectedHostGuard(hostID)
	m := NewLANManager(guard(handler), &authState{}, defaultPort, log, sink)
	m.loopback = guard(m.loopback)
	m.guard = guard
	return m
}

// expectedHostGuard prevents a saved address from sending work to a different
// AO installation after that address is reassigned. Older clients omit the
// header; auth still applies to them as before.
func expectedHostGuard(hostID string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if expected := r.Header.Get("X-AO-Expected-Host-ID"); expected != "" && expected != hostID {
				envelope.WriteAPIError(w, r, http.StatusMisdirectedRequest, "conflict", "HOST_ID_MISMATCH", "This address belongs to another Orchestrator host; reconnect to the intended host.", nil)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// SetPasswordHash rotates the connection password, clears lockouts inherited
// from the old credential, and closes existing LAN connections (including
// upgraded WebSockets). Satisfies controllers.LANController.
func (m *LANManager) SetPasswordHash(hash string) {
	m.transitionMu.Lock()
	defer m.transitionMu.Unlock()
	if m.state.currentHash() == hash {
		return
	}
	m.state.setHash(hash)
	m.lock.resetAll()
	m.mu.Lock()
	ln := m.ln
	m.mu.Unlock()
	if ln != nil {
		if err := ln.closeConnections(""); err != nil {
			m.log.Warn("close LAN connections after password rotation", "err", err)
		}
	}
}

// SetAccountTokenHash rotates the separate account credential without changing
// the password used for direct/mobile pairing. Only connections authenticated
// with the retired account token are closed; the pairing request must survive.
func (m *LANManager) SetAccountTokenHash(hash string) {
	m.transitionMu.Lock()
	defer m.transitionMu.Unlock()
	previous := m.state.accountHash()
	if previous == hash {
		return
	}
	m.state.setAccountHash(hash)
	m.lock.resetAll()
	m.mu.Lock()
	ln := m.ln
	m.mu.Unlock()
	if ln != nil && previous != "" {
		_ = ln.closeConnections(previous)
	}
}

// UseDeviceCredentials makes the listener accept device tokens and pairing
// codes. Call it before Start.
func (m *LANManager) UseDeviceCredentials(devices *mobilebridge.AccessDevices, codes *mobilebridge.PairingCodes) {
	m.state.devices, m.state.codes = devices, codes
}

// UseAgentTokens makes the listener accept named agent tokens. Call it before Start.
func (m *LANManager) UseAgentTokens(agents *access.Registry) {
	m.state.agents = agents
}

// SetPasswordLoginDisabled turns the pairing password off or on. Off closes its connections.
func (m *LANManager) SetPasswordLoginDisabled(off bool) {
	m.transitionMu.Lock()
	defer m.transitionMu.Unlock()
	if m.state.passwordOff.Swap(off) == off || !off {
		return
	}
	m.DisconnectCredential(m.state.currentHash())
}

// DisconnectCredential closes the connections of the credential with this SHA-256.
func (m *LANManager) DisconnectCredential(hash string) {
	if hash == "" {
		return // closeConnections("") would close every connection
	}
	m.mu.Lock()
	ln := m.ln
	m.mu.Unlock()
	if ln != nil {
		_ = ln.closeConnections(hash)
	}
}

// ConnectedCredentials returns the SHA-256 of each credential with an open connection.
func (m *LANManager) ConnectedCredentials() map[string]bool {
	m.mu.Lock()
	ln := m.ln
	m.mu.Unlock()
	connected := map[string]bool{}
	if ln == nil {
		return connected
	}
	ln.mu.Lock()
	defer ln.mu.Unlock()
	for conn := range ln.conns {
		if conn.tokenHash != "" {
			connected[conn.tokenHash] = true
		}
	}
	return connected
}

// AccountTokenHash returns the currently accepted account credential digest.
func (m *LANManager) AccountTokenHash() string { return m.state.accountHash() }

// PasswordHash returns the current connection password hash. Used to snapshot the
// prior hash before an enable/regenerate so a failed persist can be rolled back.
// Satisfies controllers.LANController.
func (m *LANManager) PasswordHash() string {
	return m.state.currentHash()
}

// Start binds the authenticated listener on every interface for Connect Mobile.
func (m *LANManager) Start(port int) (int, error) {
	return m.start(port, "0.0.0.0")
}

// StartLoopback binds the same authenticated handler only where a local tunnel
// connector can reach it. A running listener cannot silently change bind mode.
func (m *LANManager) StartLoopback(port int) (int, error) {
	return m.start(port, "127.0.0.1")
}

func (m *LANManager) start(port int, host string) (int, error) {
	m.transitionMu.Lock()
	defer m.transitionMu.Unlock()
	m.mu.Lock()
	if m.srv != nil {
		defer m.mu.Unlock()
		if m.bindHost != host {
			return 0, errors.Errorf("authenticated listener already bound to %s; disable it before changing modes", m.bindHost)
		}
		return m.bound, nil // idempotent
	}
	if port == 0 {
		port = m.defaultPort
	}
	addr := fmt.Sprintf("%s:%d", host, port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		if !isAddrInUse(err) {
			m.mu.Unlock()
			return 0, errors.Errorf("bind authenticated listener %s: %w", addr, err)
		}
		if ln, err = net.Listen("tcp", fmt.Sprintf("%s:0", host)); err != nil {
			m.mu.Unlock()
			return 0, errors.Errorf("bind authenticated listener ephemeral on %s: %w", host, err)
		}
		m.log.Warn("LAN port in use; bound ephemeral", "wanted", port, "bound", ln.Addr())
	}
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		m.mu.Unlock()
		_ = ln.Close()
		return 0, errors.Errorf("bind LAN: unexpected listener address type %T", ln.Addr())
	}
	streamCtx, cancel := context.WithCancel(context.Background())
	tracked := &lanListener{Listener: ln, conns: make(map[*lanConn]struct{})}
	m.ln, m.cancel = tracked, cancel
	m.bound = tcpAddr.Port
	m.bindHost = host
	m.srv = &http.Server{
		Handler:           m.dispatch(),
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return streamCtx },
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			return context.WithValue(ctx, lanConnContextKey{}, conn)
		},
	}
	// HTTP/2 without TLS (prior knowledge) lets a desktop carry a remote
	// preview's hundreds of module requests over one connection; over HTTP/1.1
	// each waits its turn on a handful of connections, a round trip apiece.
	// HTTP/1.1 clients and WebSocket upgrades are unaffected.
	m.srv.Protocols = new(http.Protocols)
	m.srv.Protocols.SetHTTP1(true)
	m.srv.Protocols.SetUnencryptedHTTP2(true)
	srv := m.srv
	boundPort := m.bound
	m.mu.Unlock()
	go func() {
		if err := srv.Serve(tracked); err != nil && !errors.Is(err, http.ErrServerClosed) {
			m.log.Error("LAN listener serve", "err", err)
		}
	}()
	m.log.Info("LAN listener started", "addr", ln.Addr())
	return boundPort, nil
}

// Stop cancels LAN request contexts and drains the listener within ctx. It
// closes remaining connections, including hijacked WebSockets, before clearing
// the bound state. A grace-period error is returned after cleanup completes.
func (m *LANManager) Stop(ctx context.Context) error {
	m.transitionMu.Lock()
	defer m.transitionMu.Unlock()
	m.mu.Lock()
	srv, ln, cancel := m.srv, m.ln, m.cancel
	m.mu.Unlock()
	if srv == nil {
		return nil
	}
	cancel()
	err := srv.Shutdown(ctx)
	if err != nil {
		err = errors.Join(err, srv.Close())
	}
	// Stop may run before Serve registers its listener with http.Server.
	// Close our listener explicitly even when Shutdown had nothing to close.
	err = errors.Join(err, ln.Close())
	// Shutdown and Close deliberately leave hijacked connections alone. The
	// listener owns them until their actual Close, even after HTTP's handoff.
	err = errors.Join(err, ln.closeConnections(""))
	m.mu.Lock()
	m.srv, m.ln, m.cancel, m.bound, m.bindHost = nil, nil, nil, 0, ""
	m.mu.Unlock()
	return err
}

func (m *LANManager) dispatch() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == lanTunnelPath {
			m.tunnel.ServeHTTP(w, r)
			return
		}
		if r.Method == http.MethodPost && r.URL.RawPath == "" && lanHookPath.MatchString(r.URL.Path) {
			m.hooks.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == loopbackTunnelPath {
			m.loopback.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == lendPath {
			m.serveLendPath(w, r)
			return
		}
		m.handler.ServeHTTP(w, r)
	})
}

// lanListener tracks the lifetime of the underlying connections rather than
// HTTP states: a WebSocket leaves http.Server's registry when it is hijacked.
type lanListener struct {
	net.Listener
	mu        sync.Mutex
	conns     map[*lanConn]struct{}
	closed    bool
	closeOnce sync.Once
	closeErr  error
}

func (l *lanListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		_ = conn.Close()
		return nil, net.ErrClosed
	}
	tracked := &lanConn{Conn: conn, owner: l}
	l.conns[tracked] = struct{}{}
	return tracked, nil
}

func (l *lanListener) Close() error {
	l.closeOnce.Do(func() {
		l.mu.Lock()
		l.closed = true
		l.mu.Unlock()
		l.closeErr = l.Listener.Close()
	})
	return l.closeErr
}

// An empty tokenHash closes every connection; account rotation passes the
// retired token's hash so password-authenticated clients keep their connections.
func (l *lanListener) closeConnections(tokenHash string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	var errs []error
	for conn := range l.conns {
		if tokenHash != "" && conn.tokenHash != tokenHash {
			continue
		}
		// Keep selection and TCP close atomic with credential recording. Calling
		// lanConn.Close here would re-enter mu; close its underlying socket instead.
		if err := conn.Conn.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
			errs = append(errs, err)
		}
		delete(l.conns, conn)
	}
	return errors.Join(errs...)
}

type lanConnContextKey struct{}

type lanConn struct {
	net.Conn
	owner *lanListener
	// Last authenticated credential, guarded by owner.mu; includes hijacked streams.
	tokenHash string
}

// Preserve the TCP capabilities net/http uses for response copying and sending
// a FIN before closing connections with unread request bodies.
func (c *lanConn) ReadFrom(r io.Reader) (int64, error) { return io.Copy(c.Conn, r) }

func (c *lanConn) CloseWrite() error {
	if conn, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return conn.CloseWrite()
	}
	return nil
}

func (c *lanConn) Close() error {
	err := c.Conn.Close()
	c.owner.mu.Lock()
	delete(c.owner.conns, c)
	c.owner.mu.Unlock()
	return err
}

// Running reports whether the LAN listener is currently serving.
func (m *LANManager) Running() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.srv != nil
}

// BoundPort returns the port the listener is bound to, or 0 when not running.
func (m *LANManager) BoundPort() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.bound
}
