package controllers

import (
	"context"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/linkedproject"
)

// LinkedProjectService knows the projects that also run in other places.
type LinkedProjectService interface {
	List(ctx context.Context, project domain.ProjectID) ([]linkedproject.Project, error)
	Send(ctx context.Context, out linkedproject.Outgoing) (*linkedproject.Sent, error)
	Suggest(ctx context.Context, id string, refused error) error
	Running(ctx context.Context, project domain.ProjectID) (int, error)
	Nudge()
	// Offered says that projects of this computer can run in other places too.
	Offered(ctx context.Context) bool
	// StartedElsewhere records a session in another place that was started for the project's orchestrator here.
	StartedElsewhere(ctx context.Context, project domain.ProjectID, session domain.SessionRef) error
}

// WorkerElsewhereRequest names a session in another place.
type WorkerElsewhereRequest struct {
	Place     string `json:"place" minLength:"1" maxLength:"200" description:"cloud, or a computer's hostId."`
	SessionID string `json:"sessionId" minLength:"1" maxLength:"200"`
}

// LinkedProjectsQuery is the query of GET /api/v1/linked-projects.
type LinkedProjectsQuery struct {
	Project string `query:"project,omitempty" description:"Only this project."`
}

// LinkedProjectsResponse is the body of GET /api/v1/linked-projects.
type LinkedProjectsResponse struct {
	HostID    string                  `json:"hostId" description:"This computer's place."`
	Available bool                    `json:"available,omitempty" description:"Projects of this computer can run in other places too: it, or the desktop app on it, is connected to Orchestrator Cloud, which offers it."`
	Projects  []linkedproject.Project `json:"projects"`
}

// LinkedProjectParam names a project of this computer.
type LinkedProjectParam struct {
	ProjectID string `path:"projectId"`
}

// LinkedProjectsController serves projects linked to AO Cloud. No route links
// one: that happens in AO Cloud, and this computer follows it.
type LinkedProjectsController struct {
	Svc    LinkedProjectService
	HostID string
}

// Register mounts the linked project routes on the supplied router.
func (c *LinkedProjectsController) Register(r chi.Router) {
	r.Get("/linked-projects", c.list)
	r.Post("/projects/sync-nudge", c.nudge)
	r.Post("/linked-projects/{projectId}/workers", c.startedElsewhere)
}

func (c *LinkedProjectsController) startedElsewhere(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/linked-projects/{projectId}/workers")
		return
	}
	var in WorkerElsewhereRequest
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	if err := c.Svc.StartedElsewhere(r.Context(), domain.ProjectID(chi.URLParam(r, "projectId")), domain.SessionRef{Place: in.Place, SessionID: in.SessionID}); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *LinkedProjectsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/linked-projects")
		return
	}
	projects, err := c.Svc.List(r.Context(), domain.ProjectID(r.URL.Query().Get("project")))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, LinkedProjectsResponse{HostID: c.HostID, Available: c.Svc.Offered(r.Context()), Projects: projects})
}

func (c *LinkedProjectsController) nudge(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/projects/sync-nudge")
		return
	}
	c.Svc.Nudge()
	w.WriteHeader(http.StatusAccepted)
}

// sentElsewhere answers a send to a session that runs in another place. A token
// is limited to sessions its grant can be checked against, so to this computer.
func (c *SessionsController) sentElsewhere(w http.ResponseWriter, r *http.Request, in SendSessionMessageRequest, message string) bool {
	if c.Places == nil {
		return false
	}
	if access.CallerFrom(r.Context()).Grant != nil {
		if in.Place == "" || strings.EqualFold(in.Place, linkedproject.PlaceHere) {
			return false
		}
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "PLACE_NOT_ALLOWED", "An access token can message only sessions on this computer.", nil)
		return true
	}
	sent, err := c.Places.Send(r.Context(), linkedproject.Outgoing{
		To: string(sessionID(r)), Place: in.Place, Sender: domain.SessionID(in.SenderSessionID), Text: message,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return true
	}
	if sent == nil {
		return false
	}
	envelope.WriteJSON(w, http.StatusOK, SendSessionMessageResponse{
		OK: true, SessionID: sessionID(r), Message: message, Place: sent.Place, PlaceName: sent.PlaceName, State: sent.State,
	})
	return true
}

// suggestPlace adds to a refused send without a place where else its session id
// runs.
func (c *SessionsController) suggestPlace(r *http.Request, in SendSessionMessageRequest, refused error) error {
	if c.Places == nil || in.Place != "" || access.CallerFrom(r.Context()).Grant != nil {
		return refused
	}
	return c.Places.Suggest(r.Context(), string(sessionID(r)), refused)
}
