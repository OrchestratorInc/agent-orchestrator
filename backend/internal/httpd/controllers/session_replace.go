package controllers

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionreplace"
)

// SessionReplaceService starts a new session in the worktree of a session that
// cannot resume.
type SessionReplaceService interface {
	Preview(ctx context.Context, id domain.SessionID) (sessionreplace.Preview, error)
	Start(ctx context.Context, id domain.SessionID, clientRequestID, note string) (domain.SessionRecord, error)
}

// SessionReplaceController serves the session replacement routes.
type SessionReplaceController struct {
	Svc SessionReplaceService
}

// Register mounts the replacement routes.
func (c *SessionReplaceController) Register(r chi.Router) {
	r.Get("/sessions/{sessionId}/replacement", c.preview)
	r.Post("/sessions/{sessionId}/replace", c.replace)
}

func (c *SessionReplaceController) preview(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		writeReplaceError(w, r, errReplaceDisabled)
		return
	}
	p, err := c.Svc.Preview(r.Context(), sessionID(r))
	if err != nil {
		writeReplaceError(w, r, err)
		return
	}
	out := SessionReplacementResponse{
		Allowed: p.Allowed, Branch: p.Branch, WorkspacePath: p.WorkspacePath, Note: p.Note, ClaimsUnknown: p.ClaimsUnknown,
	}
	if p.Refusal != nil {
		out.Refusal = &SessionReplacementRefusal{Code: p.Refusal.Code, Message: p.Refusal.Message}
	}
	for _, claim := range p.Claims {
		out.Claims = append(out.Claims, SessionReplacementClaim{ID: claim.ID, Title: claim.Title, State: claim.State})
	}
	if p.Replaces != nil {
		out.Replaces = &SessionReplacementLink{SessionID: p.Replaces.SessionID, Title: p.Replaces.Title, Exists: p.Replaces.Exists}
	}
	for _, link := range p.ReplacedBy {
		out.ReplacedBy = append(out.ReplacedBy, SessionReplacementLink{SessionID: link.SessionID, Title: link.Title, Exists: link.Exists})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *SessionReplaceController) replace(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		writeReplaceError(w, r, errReplaceDisabled)
		return
	}
	var in ReplaceSessionRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if strings.TrimSpace(in.ClientRequestID) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "CLIENT_REQUEST_ID_REQUIRED", "clientRequestId is required", nil)
		return
	}
	rec, err := c.Svc.Start(r.Context(), sessionID(r), in.ClientRequestID, in.Note)
	if err != nil {
		writeReplaceError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, ReplaceSessionResponse{SessionID: rec.ID, DisplayName: rec.DisplayName})
}

var errReplaceDisabled = errors.New("session replacement is not enabled")

func writeReplaceError(w http.ResponseWriter, r *http.Request, err error) {
	var refusal *sessionreplace.Refusal
	switch {
	case errors.Is(err, errReplaceDisabled):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "SESSION_REPLACE_DISABLED", "Session replacement is not available on this daemon", nil)
	case errors.Is(err, sessionreplace.ErrSessionNotFound):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "SESSION_NOT_FOUND", "Session not found", nil)
	case errors.Is(err, sessionreplace.ErrNoteRequired):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "NOTE_REQUIRED", "The handoff note is required", nil)
	case errors.As(err, &refusal):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", refusal.Code, refusal.Message, nil)
	default:
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "SESSION_REPLACE_FAILED", err.Error(), nil)
	}
}
