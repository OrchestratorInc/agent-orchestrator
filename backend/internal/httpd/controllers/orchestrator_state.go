package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/orchestratorevent"
)

// OrchestratorStateService reads and replaces what moves with an orchestrator.
type OrchestratorStateService interface {
	State(ctx context.Context, project domain.ProjectID) (domain.OrchestratorState, []string, error)
	Replace(ctx context.Context, project domain.ProjectID, state domain.OrchestratorState) (domain.OrchestratorState, []string, error)
}

// OrchestratorStateResponse answers GET and PUT
// /api/v1/projects/{id}/orchestrator/state.
type OrchestratorStateResponse struct {
	domain.OrchestratorState
	LeftOut []string `json:"leftOut" description:"GET: the instructions of the open follow-ups about a worker, which do not move. PUT: those of the follow-ups that cannot be kept here."`
}

// ReplaceOrchestratorStateRequest is the body of PUT
// /api/v1/projects/{id}/orchestrator/state. A part that is left out keeps what is here.
type ReplaceOrchestratorStateRequest struct {
	Routines  []domain.CarriedRoutine  `json:"routines,omitempty"`
	FollowUps []domain.CarriedFollowUp `json:"followUps,omitempty"`
	Settings  domain.CarriedSettings   `json:"settings,omitzero"`
}

// OrchestratorStateController serves the state an orchestrator takes along
// when it moves.
type OrchestratorStateController struct {
	Svc OrchestratorStateService
}

// Register mounts the orchestrator state routes.
func (c *OrchestratorStateController) Register(r chi.Router) {
	r.Get("/projects/{id}/orchestrator/state", c.get)
	r.Put("/projects/{id}/orchestrator/state", c.put)
}

func (c *OrchestratorStateController) get(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/projects/{id}/orchestrator/state")
		return
	}
	state, leftOut, err := c.Svc.State(r.Context(), domain.ProjectID(chi.URLParam(r, "id")))
	writeOrchestratorState(w, r, state, leftOut, err)
}

func (c *OrchestratorStateController) put(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/projects/{id}/orchestrator/state")
		return
	}
	var in ReplaceOrchestratorStateRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	state, leftOut, err := c.Svc.Replace(r.Context(), domain.ProjectID(chi.URLParam(r, "id")), domain.OrchestratorState(in))
	writeOrchestratorState(w, r, state, leftOut, err)
}

func writeOrchestratorState(w http.ResponseWriter, r *http.Request, state domain.OrchestratorState, leftOut []string, err error) {
	var refused *apierr.Error
	if errors.As(err, &refused) && refused.Code == orchestratorevent.StateRefusedCode {
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", refused.Code, refused.Message, refused.Details)
		return
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if leftOut == nil {
		leftOut = []string{}
	}
	envelope.WriteJSON(w, http.StatusOK, OrchestratorStateResponse{OrchestratorState: state, LeftOut: leftOut})
}
