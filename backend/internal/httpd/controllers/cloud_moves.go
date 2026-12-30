package controllers

import (
	"context"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudmove"
)

// cloudMoveWait is how long the app's ask for a move is held open.
const cloudMoveWait = 25 * time.Second

// CloudMoveService relays moves to and from Orchestrator Cloud to the desktop app (internal/service/cloudmove).
type CloudMoveService interface {
	Start(req cloudmove.Request) (cloudmove.Status, error)
	Status(subject cloudmove.Subject) (cloudmove.Status, bool)
	Cancel(subject cloudmove.Subject) error
	Next(ctx context.Context, app cloudmove.App) cloudmove.Work
	Report(id string, status cloudmove.Status) error
}

// CloudMovesController serves the CLI's moves to and from Orchestrator Cloud,
// and hands them to the desktop app. Every route sits under /api/v1/desktop,
// so the mobile LAN listener never serves them.
type CloudMovesController struct {
	Svc CloudMoveService
}

// StartCloudMoveRequest starts a move to or from Orchestrator Cloud.
type StartCloudMoveRequest struct {
	CloudOrgID       string `json:"cloudOrgId,omitempty" description:"The Cloud organization the subject is in, when it moves to this computer. Absent moves it to Orchestrator Cloud."`
	ProjectID        string `json:"projectId,omitempty" description:"This computer's project, for a move here."`
	WaitForSessionID string `json:"waitForSessionId,omitempty" description:"The session whose turn ends before it moves."`
}

// CloudMoveResponse is where a move stands.
type CloudMoveResponse struct {
	Move cloudmove.Status `json:"move"`
}

// CloudMoveIDParam names a move the app runs.
type CloudMoveIDParam struct {
	MoveID string `path:"moveId"`
}

// Register mounts the routes.
func (c *CloudMovesController) Register(r chi.Router) {
	for path, kind := range map[string]string{
		"/desktop/cloud-moves/sessions/{sessionId}": cloudmove.KindSession,
		"/desktop/cloud-moves/projects/{id}":        cloudmove.KindProject,
	} {
		subject := func(r *http.Request) cloudmove.Subject {
			if kind == cloudmove.KindSession {
				return cloudmove.Subject{Kind: kind, ID: string(sessionID(r))}
			}
			return cloudmove.Subject{Kind: kind, ID: string(projectID(r))}
		}
		r.Post(path, func(w http.ResponseWriter, r *http.Request) { c.start(w, r, subject(r)) })
		r.Get(path, func(w http.ResponseWriter, r *http.Request) { c.status(w, r, subject(r)) })
		r.Delete(path, func(w http.ResponseWriter, r *http.Request) { c.cancel(w, r, subject(r)) })
	}
	r.Post("/desktop/cloud-moves/next", c.next)
	r.Put("/desktop/cloud-moves/{moveId}/status", c.report)
}

func (c *CloudMovesController) ready(w http.ResponseWriter, r *http.Request) bool {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, r.URL.Path)
		return false
	}
	return true
}

func (c *CloudMovesController) start(w http.ResponseWriter, r *http.Request, subject cloudmove.Subject) {
	var in StartCloudMoveRequest
	if !c.ready(w, r) || !decodeCloudMove(w, r, &in) {
		return
	}
	move, err := c.Svc.Start(cloudmove.Request{Subject: subject, CloudOrgID: in.CloudOrgID, ProjectID: in.ProjectID, WaitForSessionID: in.WaitForSessionID})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, CloudMoveResponse{Move: move})
}

func (c *CloudMovesController) status(w http.ResponseWriter, r *http.Request, subject cloudmove.Subject) {
	if !c.ready(w, r) {
		return
	}
	move, found := c.Svc.Status(subject)
	if !found {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "NO_MOVE", "It has no move to or from Orchestrator Cloud run by this computer.", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CloudMoveResponse{Move: move})
}

func (c *CloudMovesController) cancel(w http.ResponseWriter, r *http.Request, subject cloudmove.Subject) {
	if !c.ready(w, r) {
		return
	}
	if err := c.Svc.Cancel(subject); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *CloudMovesController) next(w http.ResponseWriter, r *http.Request) {
	var in cloudmove.App
	if !c.ready(w, r) || !decodeCloudMove(w, r, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), cloudMoveWait)
	defer cancel()
	envelope.WriteJSON(w, http.StatusOK, c.Svc.Next(ctx, in))
}

func (c *CloudMovesController) report(w http.ResponseWriter, r *http.Request) {
	var in cloudmove.Status
	if !c.ready(w, r) || !decodeCloudMove(w, r, &in) {
		return
	}
	if err := c.Svc.Report(chi.URLParam(r, "moveId"), in); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func decodeCloudMove(w http.ResponseWriter, r *http.Request, into any) bool {
	if err := decodeJSON(r, into); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return false
	}
	return true
}
