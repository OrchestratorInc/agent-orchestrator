package httpd

import (
	"context"
	"io"
	"net/http"
	"strings"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
)

const verifyRunPath = "/api/v1/verify-run"

const verifyRunOff = "Test suite is off there. The Orchestrator app turns it on when it connects to that machine " +
	"while Test suite is on in the app (Settings > General, with Developer mode on), and so does `ao remote setup`."

// UseVerifyHost sets what tests a change that another of the account's
// computers sends, while enabled says that this machine takes part in the Test
// suite preview. It reads and writes the connection until the test ends.
func (m *LANManager) UseVerifyHost(host func(context.Context, io.ReadWriter) error, enabled func(context.Context) bool) {
	m.verifyHost, m.verifyOn = host, enabled
}

// serveVerifyRun tests the change of another computer on this machine. That
// runs the project's commands as this user, so it takes the person's sign-in.
func (m *LANManager) serveVerifyRun(w http.ResponseWriter, r *http.Request) {
	if requestscope.CredentialFrom(r.Context()).Kind == requestscope.CredentialAgent {
		writeGrantRefused(w, r, &access.Refusal{Reason: access.ReasonCatalog, Message: "an agent token cannot run a test on this machine: it is not a catalog action"})
		return
	}
	if m.verifyHost == nil {
		http.NotFound(w, r)
		return
	}
	if !m.verifyOn(r.Context()) {
		refuseLoopback(w, verifyRunOff)
		return
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "a WebSocket upgrade is required", http.StatusBadRequest)
		return
	}
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	conn := websocket.NetConn(r.Context(), ws, websocket.MessageBinary)
	defer func() { _ = conn.Close() }()
	if err := m.verifyHost(r.Context(), conn); err != nil {
		m.log.Warn("a test for another computer ended with an error", "err", err)
	}
}
