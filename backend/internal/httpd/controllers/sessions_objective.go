package controllers

import (
	"context"
	"database/sql"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

type SessionObjectiveStore interface {
	GetSessionObjective(ctx context.Context, sessionID domain.SessionID) (domain.SessionObjective, bool, error)
	UpsertSessionObjective(ctx context.Context, sessionID domain.SessionID, projectID domain.ProjectID, input domain.SessionObjectiveInput, now time.Time) (domain.SessionObjective, error)
	UpdateSessionCriterionState(ctx context.Context, sessionID domain.SessionID, criterionID string, input domain.UpdateCriterionStateInput, now time.Time) (domain.SessionObjective, error)
}

type SessionObjectiveResponse struct {
	Objective *domain.SessionObjective `json:"objective"`
}

type ObjectiveCriterionParam struct {
	SessionID   string `path:"sessionId" description:"Session identifier"`
	CriterionID string `path:"criterionId" description:"Acceptance criterion identifier"`
}

func (c *SessionsController) getObjective(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.Objectives == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/sessions/{sessionId}/objective")
		return
	}
	id := sessionID(r)
	if _, err := c.Svc.GetRecord(r.Context(), id); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	obj, found, err := c.Objectives.GetSessionObjective(r.Context(), id)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if !found {
		envelope.WriteJSON(w, http.StatusOK, SessionObjectiveResponse{Objective: nil})
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionObjectiveResponse{Objective: &obj})
}

func (c *SessionsController) upsertObjective(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.Objectives == nil {
		apispec.NotImplemented(w, r, http.MethodPut, "/api/v1/sessions/{sessionId}/objective")
		return
	}
	id := sessionID(r)
	rec, err := c.Svc.GetRecord(r.Context(), id)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	var in domain.SessionObjectiveInput
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if err := in.Validate(); err != nil {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_OBJECTIVE", err.Error(), nil))
		return
	}
	obj, err := c.Objectives.UpsertSessionObjective(r.Context(), id, rec.ProjectID, in, time.Now().UTC())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionObjectiveResponse{Objective: &obj})
}

func (c *SessionsController) updateObjectiveCriterion(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.Objectives == nil {
		apispec.NotImplemented(w, r, http.MethodPatch, "/api/v1/sessions/{sessionId}/objective/criteria/{criterionId}")
		return
	}
	id := sessionID(r)
	criterionID := strings.TrimSpace(chi.URLParam(r, "criterionId"))
	if criterionID == "" {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_CRITERION_ID", "Criterion id is required", nil))
		return
	}
	if _, err := c.Svc.GetRecord(r.Context(), id); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	var in domain.UpdateCriterionStateInput
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if err := in.Validate(); err != nil {
		envelope.WriteError(w, r, apierr.Invalid("INVALID_CRITERION_STATUS", err.Error(), nil))
		return
	}
	obj, err := c.Objectives.UpdateSessionCriterionState(r.Context(), id, criterionID, in, time.Now().UTC())
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			envelope.WriteError(w, r, apierr.NotFound("CRITERION_NOT_FOUND", "Unknown objective or criterion"))
			return
		}
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionObjectiveResponse{Objective: &obj})
}
