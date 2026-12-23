package httpd

import (
	"net/http"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/access"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/requestscope"
)

const lendPath = "/api/v1/lend"

// SetLender serves a lending Mac's connection on lendPath, behind the remote
// door's auth and host guard. Agent tokens are refused.
func (m *LANManager) SetLender(h http.Handler) {
	serve := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requestscope.CredentialFrom(r.Context()).Kind == requestscope.CredentialAgent {
			writeGrantRefused(w, r, &access.Refusal{Reason: access.ReasonCatalog, Message: "an agent token cannot lend a browser or screen to this machine: it is not a catalog action"})
			return
		}
		h.ServeHTTP(w, r)
	})
	handler := m.guard(m.auth(serve))
	m.mu.Lock()
	m.lend = handler
	m.mu.Unlock()
}

func (m *LANManager) serveLendPath(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	h := m.lend
	m.mu.Unlock()
	if h == nil {
		notFoundJSON(w, r)
		return
	}
	h.ServeHTTP(w, r)
}
