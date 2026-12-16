package controllers

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/orchestratorevent"
)

// WakeService is the controller-facing wake outcome contract.
type WakeService interface {
	Done(ctx context.Context, sessionID domain.SessionID, in domain.WakeDoneInput) (orchestratorevent.WakeResult, error)
}

// WakeController owns an orchestrator session's /wake routes.
type WakeController struct{ Svc WakeService }

// Register mounts wake routes on r.
func (c *WakeController) Register(r chi.Router) {
	r.Post("/sessions/{sessionId}/wake/done", c.done)
}

func (c *WakeController) done(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/wake/done")
		return
	}
	var req WakeDoneRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	res, err := c.Svc.Done(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), domain.WakeDoneInput{
		Outcome: domain.WakeOutcome(req.Outcome), Reason: req.Reason, Message: req.Message, WakeKey: req.WakeKey,
	})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "WAKE_DONE_FAILED", "Unable to end the wake")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, WakeDoneResponse{
		WakeKey: res.WakeKey, Outcome: string(res.Outcome), DowngradedBy: res.DowngradedBy,
		NotificationID: res.NotificationID, DigestItemID: res.DigestItemID, Held: res.Held,
		Undelivered: res.Undelivered,
	})
}
