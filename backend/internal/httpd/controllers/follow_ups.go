package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/orchestratorevent"
)

// FollowUpService is the controller-facing follow-up contract.
type FollowUpService interface {
	Create(ctx context.Context, in orchestratorevent.CreateFollowUpInput) (domain.OrchestratorFollowUp, error)
	List(ctx context.Context, sessionID domain.SessionID, all bool) ([]domain.OrchestratorFollowUp, error)
	Cancel(ctx context.Context, sessionID domain.SessionID, id string) (domain.OrchestratorFollowUp, error)
	ListProject(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	CancelProject(ctx context.Context, projectID domain.ProjectID, id string) (domain.OrchestratorFollowUp, error)
}

// FollowUpsController owns an orchestrator session's /follow-ups routes.
type FollowUpsController struct{ Svc FollowUpService }

// Register mounts follow-up routes on r.
func (c *FollowUpsController) Register(r chi.Router) {
	r.Get("/sessions/{sessionId}/follow-ups", c.list)
	r.Post("/sessions/{sessionId}/follow-ups", c.create)
	r.Post("/sessions/{sessionId}/follow-ups/{followUpId}/cancel", c.cancel)
	r.Get("/projects/{id}/follow-ups", c.listProject)
	r.Post("/projects/{id}/follow-ups/{followUpId}/cancel", c.cancelProject)
}

func (c *FollowUpsController) listProject(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/projects/{id}/follow-ups")
		return
	}
	followUps, err := c.Svc.ListProject(r.Context(), domain.ProjectID(chi.URLParam(r, "id")))
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "FOLLOW_UP_LIST_FAILED", "Unable to list follow-ups")
		return
	}
	writeFollowUps(w, followUps)
}

func (c *FollowUpsController) cancelProject(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/projects/{id}/follow-ups/{followUpId}/cancel")
		return
	}
	f, err := c.Svc.CancelProject(r.Context(), domain.ProjectID(chi.URLParam(r, "id")), chi.URLParam(r, "followUpId"))
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "FOLLOW_UP_CANCEL_FAILED", "Unable to cancel the follow-up")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, followUpResponse(f))
}

func writeFollowUps(w http.ResponseWriter, followUps []domain.OrchestratorFollowUp) {
	response := ListFollowUpsResponse{FollowUps: make([]FollowUpResponse, len(followUps))}
	for i, f := range followUps {
		response.FollowUps[i] = followUpResponse(f)
	}
	envelope.WriteJSON(w, http.StatusOK, response)
}

func (c *FollowUpsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/follow-ups")
		return
	}
	all := r.URL.Query().Get("all") == "true"
	followUps, err := c.Svc.List(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), all)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "FOLLOW_UP_LIST_FAILED", "Unable to list follow-ups")
		return
	}
	writeFollowUps(w, followUps)
}

func (c *FollowUpsController) create(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/follow-ups")
		return
	}
	var req CreateFollowUpRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	maxSeconds := int64(orchestratorevent.MaxFollowUpDelay / time.Second)
	if req.DelaySeconds < 0 || req.DelaySeconds > maxSeconds || req.TimeoutSeconds < 0 || req.TimeoutSeconds > maxSeconds {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_FOLLOW_UP", "Delay and timeout must be from 1 second to 30 days", nil)
		return
	}
	f, err := c.Svc.Create(r.Context(), orchestratorevent.CreateFollowUpInput{
		SessionID: domain.SessionID(chi.URLParam(r, "sessionId")), Delay: time.Duration(req.DelaySeconds) * time.Second,
		WorkerID: domain.SessionID(req.WorkerID), State: req.State, Instruction: req.Instruction,
		Timeout: time.Duration(req.TimeoutSeconds) * time.Second,
		User:    req.User, Unless: req.Unless, MaxAttempts: req.MaxAttempts, RelatedRef: req.RelatedRef, PR: req.PR,
		RequestedBy: domain.FollowUpRequester(req.RequestedBy),
	})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "FOLLOW_UP_CREATE_FAILED", "Unable to set the follow-up")
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, followUpResponse(f))
}

func (c *FollowUpsController) cancel(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/follow-ups/{followUpId}/cancel")
		return
	}
	f, err := c.Svc.Cancel(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), chi.URLParam(r, "followUpId"))
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "FOLLOW_UP_CANCEL_FAILED", "Unable to cancel the follow-up")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, followUpResponse(f))
}

func followUpResponse(f domain.OrchestratorFollowUp) FollowUpResponse {
	out := FollowUpResponse{
		ID: f.ID, Kind: string(f.Kind), Status: string(f.Status), TargetSessionID: string(f.TargetSessionID),
		State: f.MatchState, Instruction: f.Instruction, CreatedAt: f.CreatedAt, FiredReportID: f.FiredReportID,
		TargetKind: string(f.TargetKind), Event: string(f.MatchEvent), FireMode: string(f.FireMode), RelatedRef: f.RelatedRef,
		Attempts: f.Attempts, MaxAttempts: f.MaxAttempts, Outcome: f.Outcome,
		CreatedTurnID: f.CreatedTurnID, FiredTurnID: f.FiredTurnID, RequestedBy: string(f.RequestedBy),
	}
	if !f.DueAt.IsZero() {
		due := f.DueAt
		out.DueAt = &due
	}
	if !f.ClosedAt.IsZero() {
		closed := f.ClosedAt
		out.ClosedAt = &closed
	}
	return out
}
