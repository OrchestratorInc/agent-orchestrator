package controllers

import (
	"context"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

const cancelQueuedTurnPath = "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/cancel"
const editQueuedTurnPath = "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/queue/edit"
const reorderQueuedTurnsPath = "/api/v1/sessions/{sessionId}/conversation/queue/reorder"
const queuedTurnImagePath = "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/queue/images/{index}"

type queuedImageService interface {
	QueuedTurnImage(ctx context.Context, id domain.SessionID, turnID string, index int) ([]byte, error)
}

var queuedImageTypes = map[string]bool{"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true, "image/bmp": true}

// ReorderQueuedConversationTurnsRequest rewrites the durable queue order.
type ReorderQueuedConversationTurnsRequest struct {
	TurnIDs []string `json:"turnIds"`
}

func (c *ConversationsController) cancelQueuedTurn(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", cancelQueuedTurnPath)
		return
	}
	err := c.Svc.CancelQueuedTurn(
		r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")),
		chi.URLParam(r, "turnId"),
	)
	if err != nil {
		writeQueuedTurnMutationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) editQueuedTurn(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", editQueuedTurnPath)
		return
	}
	var req EditQueuedConversationMessageRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	content, attachmentErr := conversationContent(SendConversationMessageRequest{Attachments: req.Attachments})
	if attachmentErr != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			attachmentErr.code, attachmentErr.message, nil)
		return
	}
	err := c.Svc.EditQueuedTurn(
		r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")),
		chi.URLParam(r, "turnId"),
		chatsvc.QueuedMessageEdit{Text: req.Text, Content: content, ClientMessageID: req.ClientMessageID,
			RetainedContent: req.RetainedContent, ExpectedRevision: req.ExpectedRevision},
	)
	if err != nil {
		writeQueuedTurnMutationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) reorderQueuedTurns(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", reorderQueuedTurnsPath)
		return
	}
	var req ReorderQueuedConversationTurnsRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if len(req.TurnIDs) == 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_QUEUE_REORDER_INVALID", "queued turn order is invalid", nil)
		return
	}
	err := c.Svc.ReorderQueuedTurns(
		r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")),
		req.TurnIDs,
	)
	if err != nil {
		writeQueuedTurnMutationError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *ConversationsController) queuedTurnImage(w http.ResponseWriter, r *http.Request) {
	images, ok := c.Svc.(queuedImageService)
	if !ok {
		apispec.NotImplemented(w, r, "GET", queuedTurnImagePath)
		return
	}
	index, err := strconv.Atoi(chi.URLParam(r, "index"))
	if err != nil || index < 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_QUEUED_IMAGE_INDEX_INVALID", "image index must be a non-negative integer", nil)
		return
	}
	data, err := images.QueuedTurnImage(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), chi.URLParam(r, "turnId"), index)
	switch {
	case errors.Is(err, domain.ErrQueuedTurnNotAvailable):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"CHAT_TURN_NOT_QUEUED", "that message is no longer queued", nil)
		return
	case errors.Is(err, chatsvc.ErrQueuedImageNotFound):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"CHAT_QUEUED_IMAGE_NOT_FOUND", "that queued message has no image there", nil)
		return
	case err != nil:
		writeConversationError(w, r, err)
		return
	}
	contentType := http.DetectContentType(data)
	if !queuedImageTypes[contentType] {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"CHAT_QUEUED_IMAGE_NOT_FOUND", "that queued message has no image there", nil)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	_, _ = w.Write(data)
}

func writeQueuedTurnMutationError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, chatsvc.ErrQueuedContentInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_QUEUED_CONTENT_INVALID", "queued message attachments are invalid", nil)
	case errors.Is(err, domain.ErrQueuedEditDeliveryConflict):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_QUEUED_EDIT_IDEMPOTENCY_CONFLICT", "queued edit recovery key belongs to a different request", nil)
	case errors.Is(err, chatsvc.ErrQueuedEditConflict):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_QUEUED_EDIT_CONFLICT", "that queued message changed; reopen it before editing", nil)
	case errors.Is(err, chatsvc.ErrQueuedTurnTextRequired):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_QUEUED_TEXT_REQUIRED", "queued message text is required", nil)
	case errors.Is(err, domain.ErrQueuedTurnNotAvailable):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_TURN_NOT_QUEUED", "that message is no longer queued", nil)
	case errors.Is(err, chatsvc.ErrInvalidQueuedTurnOrder):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_QUEUE_REORDER_INVALID", "queued turn order is invalid", nil)
	default:
		writeConversationError(w, r, err)
	}
}
