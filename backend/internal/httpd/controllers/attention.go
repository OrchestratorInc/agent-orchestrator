package controllers

import (
	"encoding/json"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/attention"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
)

// AttentionReporter records whether the person is at a desktop, satisfied by
// *attention.Tracker.
type AttentionReporter interface {
	Report(clientID string, attended, atComputer bool, ttl time.Duration, shows attention.Shows)
	Forget(clientID string)
}

const (
	// maxAttentionClientID bounds the client id, which arrives in the path.
	maxAttentionClientID = 128
	// maxMutedKinds and maxMutedKindLength bound mutedKinds. There are a dozen
	// kinds; the slack is for kinds added later.
	maxMutedKinds      = 32
	maxMutedKindLength = 64
)

// AttentionController owns /attention: a desktop app says whether the person is
// at its computer, so this daemon holds back phone pushes the desktop already shows.
type AttentionController struct {
	Tracker AttentionReporter
}

// Register mounts the attention routes on the supplied router.
func (c *AttentionController) Register(r chi.Router) {
	r.Put("/attention/{clientId}", c.report)
	r.Delete("/attention/{clientId}", c.forget)
}

// fromDesktop reports whether a request comes with a credential a desktop uses:
// loopback (the desktop on this machine) or the connection password or account
// token (a desktop signed in to a remote host). It turns away the callers that
// never report attention, so none does by mistake: a phone's device token, an
// agent's token or CLI, and a pairing code.
//
// It is not a boundary between a desktop and a phone. The password and the
// account token are one shared secret per host, and a paired phone can hold
// either (it can exchange its device token for the account token), so a request
// cannot tell which kind of client sent it. Holding either already gives full
// control of the host, including stopping pushes outright through
// /push/devices and /push/pairings, so accepting them here adds nothing.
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
	if !req.attendedPresent {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_ATTENDED", "attended must be true or false", nil)
		return
	}
	if req.TTLSeconds < 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_TTL", "ttlSeconds must not be negative", nil)
		return
	}
	shows, ok := attentionShows(req.Notifications)
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_NOTIFICATIONS",
			"notifications needs enabled true or false, and at most 32 mutedKinds of 1 to 64 characters", nil)
		return
	}
	// Clamp before converting: a huge value would overflow time.Duration into a
	// short positive lease that slips past the tracker's own cap.
	ttlSeconds := min(req.TTLSeconds, int(attention.MaxTTL/time.Second))
	c.Tracker.Report(id, req.Attended, req.AtComputer, time.Duration(ttlSeconds)*time.Second, shows)
	w.WriteHeader(http.StatusNoContent)
}

// attentionShows checks what the desktop says it shows. Omitted, it shows every
// notification, as desktops without notification settings do.
func attentionShows(n *AttentionNotifications) (attention.Shows, bool) {
	if n == nil {
		return attention.Shows{}, true
	}
	if !n.enabledPresent || !validMutedKinds(n.MutedKinds) {
		return attention.Shows{}, false
	}
	return attention.Shows{None: !n.Enabled, MutedKinds: n.MutedKinds}, true
}

// validMutedKinds bounds a list of muted notification kinds, which a client
// sends and the daemon keeps.
func validMutedKinds(kinds []string) bool {
	if len(kinds) > maxMutedKinds {
		return false
	}
	for _, kind := range kinds {
		// The limit is in characters, as the schema publishes it, not UTF-8 bytes.
		if kind == "" || utf8.RuneCountInString(kind) > maxMutedKindLength {
			return false
		}
	}
	return true
}

func (c *AttentionController) forget(w http.ResponseWriter, r *http.Request) {
	id, ok := c.attentionClientID(w, r, http.MethodDelete)
	if !ok {
		return
	}
	c.Tracker.Forget(id)
	w.WriteHeader(http.StatusNoContent)
}
