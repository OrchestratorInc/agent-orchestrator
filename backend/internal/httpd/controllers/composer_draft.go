package controllers

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

type composerDraftService interface {
	SetComposerDraft(domain.SessionID, string, bool)
}

// putComposerDraft records whether the chat composer holds unsent text. While
// it does, PR feedback waits to go with the user's next message.
func (c *ConversationsController) putComposerDraft(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(composerDraftService)
	if !ok {
		http.NotFound(w, r)
		return
	}
	var req ComposerDraftRequest
	if !decodeConversationBodyLimit(w, r, &req, 1<<10) {
		return
	}
	// A missing or null hasDraft is not a clear: a clear releases held feedback.
	if req.HasDraft == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_BODY", "hasDraft must be true or false", nil)
		return
	}
	svc.SetComposerDraft(domain.SessionID(chi.URLParam(r, "sessionId")), req.ComposerID, *req.HasDraft)
	w.WriteHeader(http.StatusNoContent)
}
