package controllers

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

// SlackSendService is the controller-facing contract for sending in Slack.
type SlackSendService interface {
	Send(ctx context.Context, sessionID domain.SessionID, to, text string) (string, error)
}

// SlackSendsController owns an orchestrator session's /slack-messages route.
type SlackSendsController struct{ Svc SlackSendService }

// Register mounts the route on r.
func (c *SlackSendsController) Register(r chi.Router) {
	r.Post("/sessions/{sessionId}/slack-messages", c.send)
}

func (c *SlackSendsController) send(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/slack-messages")
		return
	}
	var req SendSlackMessageRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	to, err := c.Svc.Send(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), req.To, req.Text)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SLACK_SEND_FAILED", "Unable to send in Slack")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SendSlackMessageResponse{To: to})
}
