package httpd

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
)

const loopbackTunnelPath = "/api/v1/loopback-tunnel"

const (
	loopbackRefusedHeader = "X-AO-Loopback-Refused"
	loopbackDialTimeout   = 5 * time.Second
)

func (m *LANManager) serveLoopbackTunnel(w http.ResponseWriter, r *http.Request) {
	if requestscope.CredentialFrom(r.Context()).Kind == requestscope.CredentialAgent {
		writeGrantRefused(w, r, &access.Refusal{Reason: access.ReasonCatalog, Message: "an agent token cannot open a tunnel to this machine's local ports: it is not a catalog action"})
		return
	}
	port, err := strconv.Atoi(r.URL.Query().Get("port"))
	if err != nil || port < 1 || port > 65535 || !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "a WebSocket upgrade with port 1-65535 is required", http.StatusBadRequest)
		return
	}
	if m.isOwnPort(port) {
		refuseLoopback(w, fmt.Sprintf("Port %d is this Orchestrator daemon's own port.", port))
		return
	}
	if !m.loopbackPortAllowed(r.Context(), port) {
		refuseLoopback(w, fmt.Sprintf("Port %d is not a registered session preview.", port))
		return
	}
	upstream, err := dialLoopback(r.Context(), port)
	if err != nil {
		refuseLoopback(w, fmt.Sprintf("Nothing accepted a connection on loopback port %d.", port))
		return
	}
	defer func() { _ = upstream.Close() }()
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	client := websocket.NetConn(r.Context(), ws, websocket.MessageBinary)
	defer func() { _ = client.Close() }()
	done := make(chan struct{}, 2)
	go func() { _, _ = io.Copy(client, upstream); done <- struct{}{} }()
	go func() { _, _ = io.Copy(upstream, client); done <- struct{}{} }()
	<-done
}

func refuseLoopback(w http.ResponseWriter, message string) {
	w.Header().Set(loopbackRefusedHeader, "1")
	http.Error(w, message, http.StatusForbidden)
}

func dialLoopback(ctx context.Context, port int) (net.Conn, error) {
	dialer := net.Dialer{Timeout: loopbackDialTimeout}
	conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		conn, err = dialer.DialContext(ctx, "tcp", net.JoinHostPort("::1", strconv.Itoa(port)))
	}
	return conn, err
}

// LoopbackPortPolicy reports whether a loopback port may be tunneled.
type LoopbackPortPolicy func(ctx context.Context, port int) bool

// SetLoopbackPortPolicy installs the allowlist the tunnel checks before it
// dials. With no policy installed every port is refused.
func (m *LANManager) SetLoopbackPortPolicy(p LoopbackPortPolicy) {
	m.portPolicy.Store(&p)
}

func (m *LANManager) loopbackPortAllowed(ctx context.Context, port int) bool {
	p := m.portPolicy.Load()
	return p != nil && *p != nil && (*p)(ctx, port)
}

// PreviewURLSource lists the preview URLs that live sessions registered.
type PreviewURLSource interface {
	ListPreviewSessions(ctx context.Context) ([]domain.PreviewSession, error)
}

// PreviewPortPolicy allows only loopback ports named by a live session's
// registered preview URL. A source error refuses every port.
func PreviewPortPolicy(src PreviewURLSource) LoopbackPortPolicy {
	return func(ctx context.Context, port int) bool {
		sessions, err := src.ListPreviewSessions(ctx)
		if err != nil {
			return false
		}
		for _, s := range sessions {
			if p, ok := loopbackPreviewPort(s.PreviewURL); ok && p == port {
				return true
			}
		}
		return false
	}
}

func loopbackPreviewPort(raw string) (int, bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return 0, false
	}
	switch strings.ToLower(u.Hostname()) {
	case "localhost", "127.0.0.1", "::1":
	default:
		return 0, false
	}
	if u.Port() == "" {
		if u.Scheme == "https" {
			return 443, true
		}
		return 80, true
	}
	p, err := strconv.Atoi(u.Port())
	return p, err == nil && p >= 1 && p <= 65535
}

// SetDaemonPort names the daemon's API port, which no tunnel may reach.
func (m *LANManager) SetDaemonPort(port int) { m.daemonPort.Store(int64(port)) }

func (m *LANManager) isOwnPort(port int) bool {
	return int64(port) == m.daemonPort.Load() || port == m.BoundPort()
}
