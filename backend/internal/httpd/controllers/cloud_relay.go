package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudrelay"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// CloudRelayOutbox hands the desktop app the messages waiting for sessions
// that moved to AO Cloud (internal/service/cloudrelay).
type CloudRelayOutbox interface {
	Claim() []cloudrelay.Message
	Resolve(id, outcome string) (cloudrelay.Message, error)
}

// CloudRelayUpdater tells a moved session's orchestrators what its Cloud copy did.
type CloudRelayUpdater interface {
	RelayFromCloud(ctx context.Context, u sessionsvc.CloudUpdate) (int, error)
}

// CloudRelayController serves the desktop app's side of the relay between
// orchestrators here and the workers they had that moved to AO Cloud. Its
// routes sit under /api/v1/desktop, which the mobile LAN listener never
// serves, and are outside the action catalog, so an agent token cannot reach them.
type CloudRelayController struct {
	Outbox   CloudRelayOutbox
	Sessions CloudRelayUpdater
}

// CloudRelayClaimResponse lists the messages the app now holds for a minute.
type CloudRelayClaimResponse struct {
	Messages []CloudRelayView `json:"messages"`
}

// CloudRelayMessageIDParam names a relayed message.
type CloudRelayMessageIDParam struct {
	MessageID string `path:"messageId"`
}

// CloudRelayOutcomeRequest records what became of a claimed message.
type CloudRelayOutcomeRequest struct {
	Outcome string `json:"outcome" enum:"delivered,failed,refused" description:"delivered and refused leave the outbox; failed offers the message again at the next claim, a few times."`
}

// CloudRelayUpdateRequest is a change the app saw in a moved session's Cloud copy.
type CloudRelayUpdateRequest struct {
	SessionID      string `json:"sessionId" description:"The session on this computer that moved."`
	CloudSessionID string `json:"cloudSessionId" description:"The Orchestrator Cloud session it moved to; must match the move."`
	Kind           string `json:"kind" enum:"turn_ended,needs_input,errored,pr_opened"`
	Key            string `json:"key,omitempty" maxLength:"200" description:"Names the change, so the same change reported twice is told once."`
	PRURL          string `json:"prUrl,omitempty" maxLength:"500" description:"The pull request, for pr_opened."`
	Detail         string `json:"detail,omitempty" maxLength:"2000" description:"The error, for errored; shortened before it is shown."`
}

// CloudRelayUpdateResponse says how many orchestrators were told.
type CloudRelayUpdateResponse struct {
	Told int `json:"told"`
}

// Register mounts the routes.
func (c *CloudRelayController) Register(r chi.Router) {
	r.Post("/desktop/cloud-relay/claim", c.claim)
	r.Post("/desktop/cloud-relay/messages/{messageId}/outcome", c.resolve)
	r.Post("/desktop/cloud-relay/updates", c.update)
}

func (c *CloudRelayController) claim(w http.ResponseWriter, r *http.Request) {
	if c.Outbox == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/desktop/cloud-relay/claim")
		return
	}
	claimed := c.Outbox.Claim()
	views := make([]CloudRelayView, 0, len(claimed))
	for _, msg := range claimed {
		views = append(views, cloudRelayView(msg))
	}
	envelope.WriteJSON(w, http.StatusOK, CloudRelayClaimResponse{Messages: views})
}

func (c *CloudRelayController) resolve(w http.ResponseWriter, r *http.Request) {
	if c.Outbox == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/desktop/cloud-relay/messages/{messageId}/outcome")
		return
	}
	var in CloudRelayOutcomeRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	msg, err := c.Outbox.Resolve(chi.URLParam(r, "messageId"), in.Outcome)
	switch {
	case errors.Is(err, cloudrelay.ErrInvalidOutcome):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_OUTCOME", "Unknown outcome", nil)
		return
	case errors.Is(err, cloudrelay.ErrUnknownMessage):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "CLOUD_RELAY_MESSAGE_NOT_FOUND", "No such relayed message", nil)
		return
	case err != nil:
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, cloudRelayView(msg))
}

func (c *CloudRelayController) update(w http.ResponseWriter, r *http.Request) {
	if c.Sessions == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/desktop/cloud-relay/updates")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	var in CloudRelayUpdateRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.SessionID == "" || in.CloudSessionID == "" || len(in.Key) > 200 || len(in.Detail) > 2000 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "CLOUD_UPDATE_INVALID", "sessionId and cloudSessionId are required", nil)
		return
	}
	told, err := c.Sessions.RelayFromCloud(r.Context(), sessionsvc.CloudUpdate{
		SessionID: domain.SessionID(in.SessionID), CloudSessionID: in.CloudSessionID,
		Kind: in.Kind, Key: in.Key, PRURL: in.PRURL, Detail: in.Detail,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CloudRelayUpdateResponse{Told: told})
}

func cloudRelayView(msg cloudrelay.Message) CloudRelayView {
	return CloudRelayView{
		ID: msg.ID, SessionID: msg.SessionID, OrgID: msg.OrgID, CloudSessionID: msg.CloudSessionID,
		Text: msg.Text, QueuedAt: cloudTime(msg.QueuedAt), Attempts: msg.Attempts,
	}
}
