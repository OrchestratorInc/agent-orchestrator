package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// OrchestratorStateService reads and replaces what moves with an orchestrator.
type OrchestratorStateService interface {
	State(ctx context.Context, projectID domain.ProjectID) (domain.OrchestratorState, error)
	Replace(ctx context.Context, projectID domain.ProjectID, state domain.OrchestratorState) (domain.OrchestratorState, error)
}

// OrchestratorStateController serves the state an orchestrator takes along when it moves.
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
	state, err := c.Svc.State(r.Context(), domain.ProjectID(chi.URLParam(r, "id")))
	writeOrchestratorState(w, r, state, err)
}

func (c *OrchestratorStateController) put(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/projects/{id}/orchestrator/state")
		return
	}
	var in domain.OrchestratorState
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	state, err := c.Svc.Replace(r.Context(), domain.ProjectID(chi.URLParam(r, "id")), in)
	writeOrchestratorState(w, r, state, err)
}

func writeOrchestratorState(w http.ResponseWriter, r *http.Request, state domain.OrchestratorState, err error) {
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, state)
}
