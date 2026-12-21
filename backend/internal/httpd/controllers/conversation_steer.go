package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

// steerPath is the one route this file owns, named once so the not-implemented
// answer and the spec cannot drift apart.
const steerPath = "/api/v1/sessions/{sessionId}/conversation/steer"
const steerOrSendPath = "/api/v1/sessions/{sessionId}/conversation/steer-or-send"
const queuedTurnSteerPath = "/api/v1/sessions/{sessionId}/conversation/turns/{turnId}/steer"

type steerOrSendService interface {
	SteerOrSend(context.Context, domain.SessionID, ports.ChatUserMessage, bool) (chatsvc.SteerOrSendResult, error)
}

// PromoteQueuedTurnResponse reports where one durable queued turn landed.
type PromoteQueuedTurnResponse struct {
	SourceTurnID   string `json:"sourceTurnId"`
	ProviderTurnID string `json:"providerTurnId"`
	ActivityID     string `json:"activityId"`
}

func (c *ConversationsController) steerOrSend(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(steerOrSendService)
	if !ok {
		apispec.NotImplemented(w, r, "POST", steerOrSendPath)
		return
	}
	var req SteerConversationRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if text, token := relayed(r, req.Text); token {
		req.Text, req.SenderSessionID = text, ""
	}
	// A recovery only reads the receipt, which ignores the content, as /steer's
	// does: its staged files may be gone by now, and reading them is wasted work.
	var content []ports.ChatContent
	if !req.RecoverOnly {
		attachmentErr := stagedImageSteerNeedsID(req.Attachments, req.ClientMessageID)
		attachments := req.Attachments
		if attachmentErr == nil {
			attachments, attachmentErr = c.stagedImages(r.Context(), chi.URLParam(r, "sessionId"), req.Attachments)
		}
		if attachmentErr == nil {
			content, attachmentErr = conversationContent(SendConversationMessageRequest{Attachments: attachments})
		}
		if attachmentErr != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
				attachmentErr.code, attachmentErr.message, nil)
			return
		}
	}
	result, err := svc.SteerOrSend(
		r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")),
		ports.ChatUserMessage{
			Text: req.Text, Content: content, ClientMessageID: req.ClientMessageID,
			SenderSessionID: req.SenderSessionID, Origin: domain.MessageOriginHuman,
			SenderDisplayName: senderName(r, req.SenderName, req.SenderSessionID),
		},
		req.RecoverOnly,
	)
	if err != nil {
		writeSteerError(w, r, err)
		return
	}
	// A send that fell back to a new turn is a Chat message, counted where it is
	// inserted; only a steer needs counting here.
	if !req.RecoverOnly && !result.Duplicate && result.Steered {
		recordUserMessage(r.Context(), c.UserMessages, domain.SessionID(chi.URLParam(r, "sessionId")), req.SenderSessionID, true)
	}
	response := SteerOrSendConversationResponse{Duplicate: result.Duplicate}
	if result.Steered {
		response.Outcome = "steered"
		response.ProviderTurnID = result.Steer.ProviderTurnID
		response.ActivityID = result.Steer.ActivityID
	} else {
		response.Outcome = "sent"
		response.TurnID = result.Turn.ID
		response.ProviderTurnID = result.Turn.ProviderTurnID
		response.State = result.Turn.State
	}
	envelope.WriteJSON(w, http.StatusAccepted, response)
}

// steer sends guidance into the in-flight turn.
//
// 202 rather than 200: the provider accepts the guidance and then acts on it at its
// next model-request boundary — measured about five seconds later against
// codex-cli 0.146.0. What changed by the time this returns is that the agent has the
// correction, not that it has done anything with it, and 200 would claim otherwise.
//
// Strictly better than the interrupt-and-resend it replaces: the turn keeps its id,
// its reasoning and its in-flight work, and settles `completed` rather than
// `interrupted`. That is why it is a separate route instead of a flag on send — the
// two do different things to work the user has already waited for.
func (c *ConversationsController) steer(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", steerPath)
		return
	}
	var req SteerConversationRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if req.RecoverOnly {
		result, err := c.Svc.RecoverSteer(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), req.ClientMessageID)
		if err != nil {
			writeSteerError(w, r, err)
			return
		}
		envelope.WriteJSON(w, http.StatusAccepted, SteerConversationResponse{
			ProviderTurnID: result.ProviderTurnID, ActivityID: result.ActivityID,
		})
		return
	}
	attachmentErr := stagedImageSteerNeedsID(req.Attachments, req.ClientMessageID)
	attachments := req.Attachments
	if attachmentErr == nil {
		attachments, attachmentErr = c.stagedImages(r.Context(), chi.URLParam(r, "sessionId"), req.Attachments)
	}
	if attachmentErr != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			attachmentErr.code, attachmentErr.message, nil)
		return
	}
	content, attachmentErr := conversationContent(SendConversationMessageRequest{
		Attachments: attachments,
	})
	if attachmentErr != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			attachmentErr.code, attachmentErr.message, nil)
		return
	}

	result, err := c.Svc.Steer(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")),
		ports.ChatUserMessage{
			Text:              req.Text,
			Content:           content,
			ClientMessageID:   req.ClientMessageID,
			SenderSessionID:   req.SenderSessionID,
			Origin:            domain.MessageOriginHuman,
			SenderDisplayName: senderName(r, req.SenderName, req.SenderSessionID),
		})
	if err != nil {
		writeSteerError(w, r, err)
		return
	}
	// A replay of an accepted client message id is the same steer, not a new one.
	if !result.Replayed {
		recordUserMessage(r.Context(), c.UserMessages, domain.SessionID(chi.URLParam(r, "sessionId")), req.SenderSessionID, true)
	}
	envelope.WriteJSON(w, http.StatusAccepted, SteerConversationResponse{
		ProviderTurnID: result.ProviderTurnID,
		ActivityID:     result.ActivityID,
	})
}

func (c *ConversationsController) promoteQueuedTurn(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", queuedTurnSteerPath)
		return
	}
	result, err := c.Svc.PromoteQueuedTurn(
		r.Context(),
		domain.SessionID(chi.URLParam(r, "sessionId")),
		chi.URLParam(r, "turnId"),
	)
	if err != nil {
		writeQueuedTurnSteerError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, PromoteQueuedTurnResponse{
		SourceTurnID: result.SourceTurnID, ProviderTurnID: result.ProviderTurnID,
		ActivityID: result.ActivityID,
	})
}

func writeQueuedTurnSteerError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, chatsvc.ErrTurnNotQueued):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_TURN_NOT_QUEUED", "that message is no longer queued", nil)
	case errors.Is(err, chatsvc.ErrPromotionUncertain):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_PROMOTION_UNCERTAIN",
			"the provider may have received this guidance; it will not be queued again automatically", nil)
	default:
		writeSteerError(w, r, err)
	}
}

// writeSteerError maps the refusals that are specific to steering, then falls
// through to the shared Chat mapping for everything a steer shares with the other
// conversation commands (unknown session, TUI session, no controller, provider
// refusal).
//
// The steer-specific cases are handled here rather than added to the shared mapper
// because two of them say something a generic message cannot. "There is no turn in
// flight" needs to advise sending an ordinary message, which is the opposite of what
// the same condition means to an interrupt.
func writeSteerError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, chatsvc.ErrSteerTextRequired):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_STEER_TEXT_REQUIRED", "steer text is required", nil)

	case errors.Is(err, chatsvc.ErrSteerUnsupported):
		// Permanent for this harness and a conflict rather than a 500: nothing failed,
		// the provider simply has no way to take guidance mid-turn. A client should
		// hide the control instead of retrying.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_STEER_UNSUPPORTED",
			"this agent cannot take guidance while it is working", nil)

	case errors.Is(err, chatsvc.ErrTurnNotSteerable):
		// Retryable: a compaction or review turn is running, and the same request
		// works once it ends. The provider's own explanation is carried through
		// because it names which kind of turn is in the way.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_TURN_NOT_STEERABLE", err.Error(), nil)

	case errors.Is(err, chatsvc.ErrSteerContentUnsupported):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_UNSUPPORTED_STEER_CONTENT",
			"this agent cannot steer every attachment in that message", nil)

	case errors.Is(err, chatsvc.ErrMessageNotReceived):
		// Definite, unlike CHAT_STEER_UNCERTAIN: the machine never received this
		// message, so a client may send it again under the same handle.
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found",
			"CHAT_MESSAGE_NOT_RECEIVED",
			"this message never reached the machine; it is safe to send again", nil)

	case errors.Is(err, chatsvc.ErrSteerDeliveryUncertain):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_STEER_UNCERTAIN",
			"the provider may have received this guidance; retry only with the same recovery action", nil)

	case errors.Is(err, chatsvc.ErrSteerIdempotencyConflict):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_STEER_IDEMPOTENCY_CONFLICT",
			"this delivery handle belongs to different guidance", nil)

	case errors.Is(err, chatsvc.ErrNoActiveTurn):
		// Ordinary: the turn finished while the user was typing. Steering has nothing
		// to join, and the guidance belongs in a new message — which is a different
		// instruction from the one the interrupt route gives for the same sentinel.
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_NO_ACTIVE_TURN",
			"there is no turn in flight to steer; send this as a message instead", nil)

	default:
		writeConversationError(w, r, err)
	}
}

// stagedImageSteerNeedsID refuses a steer that names a staged image but has no
// clientMessageId. Such a steer is never reserved, and its reservation is the
// write that commits the draft's lease on the file, so the file could be
// reclaimed after the agent got it.
func stagedImageSteerNeedsID(images []ConversationImageContentRequest, clientMessageID string) *attachmentError {
	if clientMessageID != "" {
		return nil
	}
	for _, image := range images {
		if image.Path != "" {
			return &attachmentError{"ATTACHMENT_PATH_UNSUPPORTED", "a steer that names a staged image needs a clientMessageId"}
		}
	}
	return nil
}
