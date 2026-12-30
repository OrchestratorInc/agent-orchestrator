package httpd

import (
	"net"
	"net/http"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessiondesktop"
)

const sessionDesktopPath = "/api/v1/session-desktop"

// SetSessionDesktop restricts the session viewer to one paired device over Tailscale Serve.
func (m *LANManager) SetSessionDesktop(view sessiondesktop.Viewer, device string, tailnet func() bool) {
	if view == nil || device == "" {
		return
	}
	h := m.guard(m.auth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		credential := requestscope.CredentialFrom(r.Context())
		allowed := func() bool {
			return requestscope.CredentialStillAccepted(r.Context()) && !m.state.viewOnly.Load() && tailnet()
		}
		if err != nil || !net.ParseIP(peer).IsLoopback() || r.URL.RawPath != "" || r.Method != http.MethodGet || !strings.HasSuffix(strings.TrimSuffix(r.Host, ":443"), ".ts.net") ||
			r.Header.Get("Tailscale-User-Login") == "" || r.Header.Get("CF-Connecting-IP") != "" || r.Header.Get("X-AO-Expected-Host-ID") == "" ||
			!authenticatedLANBearer(r) || credential.Kind != requestscope.CredentialDevice || credential.DeviceID != device || credential.ViewOnly || !allowed() {
			http.Error(w, "desktop requires a paired device over Tailscale Serve", http.StatusForbidden)
			return
		}
		view(w, r, allowed)
	})))
	m.mu.Lock()
	m.desktop = h
	m.mu.Unlock()
}
