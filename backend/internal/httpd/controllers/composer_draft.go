package controllers

import (
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type composerDraftService interface {
	SetComposerDraft(domain.SessionID, bool)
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
	svc.SetComposerDraft(domain.SessionID(chi.URLParam(r, "sessionId")), req.HasDraft)
	w.WriteHeader(http.StatusNoContent)
}
