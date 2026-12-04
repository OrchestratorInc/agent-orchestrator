package controllers

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
)

// AttentionReporter records whether the person is at a desktop, satisfied by
// *attention.Tracker.
type AttentionReporter interface {
	Report(clientID string, attended bool, ttl time.Duration)
	Forget(clientID string)
}

// maxAttentionClientID bounds the client id, which arrives in the path.
const maxAttentionClientID = 128

// AttentionController owns /attention: a desktop app says whether the person is
// using it, so this daemon holds back phone pushes the desktop already shows.
type AttentionController struct {
	Tracker AttentionReporter
}

// Register mounts the attention routes on the supplied router.
func (c *AttentionController) Register(r chi.Router) {
	r.Put("/attention/{clientId}", c.report)
	r.Delete("/attention/{clientId}", c.forget)
}

// fromDesktop reports whether a request may speak for the person at a desktop:
// the desktop on this machine (loopback) or one signed in to a remote host
// (password or account). A phone, an agent or a pairing code may not, or it
// could keep the person's phone quiet.
func fromDesktop(r *http.Request) bool {
	if fromAgent(r) {
		return false
	}
	switch requestscope.CredentialFrom(r.Context()).Kind {
	case "", requestscope.CredentialPassword, requestscope.CredentialAccount:
		return true
	default:
		return false
	}
}

// attentionClientID reads and checks {clientId}, writing the error itself.
func (c *AttentionController) attentionClientID(w http.ResponseWriter, r *http.Request, method string) (string, bool) {
	if c.Tracker == nil {
		apispec.NotImplemented(w, r, method, "/api/v1/attention/{clientId}")
		return "", false
	}
	if !fromDesktop(r) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "ATTENTION_REQUIRES_DESKTOP",
			"Only an Orchestrator desktop app can report that the person is using it", nil)
		return "", false
	}
	id := chi.URLParam(r, "clientId")
	if id == "" || len(id) > maxAttentionClientID {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_CLIENT_ID",
			"clientId must be 1 to 128 characters", nil)
		return "", false
	}
	return id, true
}

func (c *AttentionController) report(w http.ResponseWriter, r *http.Request) {
	id, ok := c.attentionClientID(w, r, http.MethodPut)
	if !ok {
		return
	}
	var req ReportAttentionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if req.TTLSeconds < 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_TTL", "ttlSeconds must not be negative", nil)
		return
	}
	c.Tracker.Report(id, req.Attended, time.Duration(req.TTLSeconds)*time.Second)
	w.WriteHeader(http.StatusNoContent)
}

func (c *AttentionController) forget(w http.ResponseWriter, r *http.Request) {
	id, ok := c.attentionClientID(w, r, http.MethodDelete)
	if !ok {
		return
	}
	c.Tracker.Forget(id)
	w.WriteHeader(http.StatusNoContent)
}
