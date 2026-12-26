package controllers

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
)

// WakeService records how an orchestrator finishes a wake.
type WakeService interface {
	FinishWake(ctx context.Context, in orchestratorevent.FinishWakeInput) error
}

// WakesController owns an orchestrator session's /wakes routes.
type WakesController struct{ Svc WakeService }

// Register mounts wake routes on r.
func (c *WakesController) Register(r chi.Router) {
	r.Post("/sessions/{sessionId}/wakes/{wakeKey}/finish", c.finish)
}

func (c *WakesController) finish(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/wakes/{wakeKey}/finish")
		return
	}
	var req FinishWakeRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if err := c.Svc.FinishWake(r.Context(), orchestratorevent.FinishWakeInput{
		SessionID: domain.SessionID(chi.URLParam(r, "sessionId")), WakeKey: chi.URLParam(r, "wakeKey"),
		Show: domain.WakeShow(req.Show), Text: req.Text, Reason: req.Reason,
	}); err != nil {
		envelope.WriteErrorWithCode(w, r, err, "FINISH_WAKE_FAILED", "Unable to finish the wake")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, FinishWakeResponse(req))
}
