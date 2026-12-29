package controllers

import (
	"context"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// NeedsYouService lists what waits for the user in an orchestrator's project.
type NeedsYouService interface {
	List(ctx context.Context, projectID domain.ProjectID) ([]domain.NeedsYouItem, error)
}

// NeedsYouController owns the /projects/{id}/needs-you route.
type NeedsYouController struct{ Svc NeedsYouService }

// Register mounts the route on r.
func (c *NeedsYouController) Register(r chi.Router) {
	r.Get("/projects/{id}/needs-you", c.list)
}

func (c *NeedsYouController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/projects/{id}/needs-you")
		return
	}
	items, err := c.Svc.List(r.Context(), domain.ProjectID(chi.URLParam(r, "id")))
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "NEEDS_YOU_LIST_FAILED", "Unable to list what needs the user")
		return
	}
	out := ListNeedsYouResponse{Items: make([]NeedsYouItemResponse, len(items))}
	for i, item := range items {
		out.Items[i] = NeedsYouItemResponse{
			ID: item.ID, Kind: string(item.Kind), Title: item.Title, More: item.More, Text: item.Text, SessionID: string(item.SessionID),
			SessionName: item.SessionName, FromOrchestrator: item.FromOrchestrator, ActivityID: item.ActivityID, PRURL: item.PRURL,
		}
		if !item.Since.IsZero() {
			out.Items[i].Since = &item.Since
		}
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}
