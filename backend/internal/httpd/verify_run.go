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

// UseVerifyHost sets what tests a change that another of the account's
// computers sends. It reads and writes the connection until the test ends.
func (m *LANManager) UseVerifyHost(host func(context.Context, io.ReadWriter) error) {
	m.verifyHost = host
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
