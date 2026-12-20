package controllers

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	teamsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/team"
	"github.com/aoagents/agent-orchestrator/backend/internal/teamcredential"
	"github.com/go-chi/chi/v5"
)

type TeamService interface {
	Execute(context.Context, domain.ProjectID, teamsvc.Request) (json.RawMessage, error)
	Hook(context.Context, domain.SessionID, string, string) (json.RawMessage, error)
}

type TeamProjectParam struct {
	ProjectID string `path:"projectId"`
}
type TeamHookSessionParam struct {
	ID string `path:"id"`
}
type TeamRequest struct {
	Operation string         `json:"operation"`
	SessionID string         `json:"sessionId,omitempty"`
	Arguments map[string]any `json:"arguments,omitempty"`
}
type TeamHookRequest struct {
	Event string `json:"event"`
	// LaunchID is the provider-process generation the callback belongs to
	// (terminal launch id or chat host boot id). Empty predates fencing.
	LaunchID string `json:"launchId,omitempty"`
}
type TeamResponse struct {
	Result any `json:"result"`
}

type TeamController struct {
	Svc         TeamService
	Credentials *teamcredential.Credentials
}

func (c *TeamController) Register(r chi.Router) {
	r.Get("/projects/{projectId}/team", c.status)
	r.Post("/projects/{projectId}/team", c.action)
	r.Post("/sessions/{id}/team-hook", c.hook)
}

func (c *TeamController) available(w http.ResponseWriter, r *http.Request) bool {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/projects/{projectId}/team")
		return false
	}
	return true
}

func (c *TeamController) status(w http.ResponseWriter, r *http.Request) {
	if !c.available(w, r) || !c.authorize(w, r, "", false) {
		return
	}
	result, err := c.Svc.Execute(r.Context(), domain.ProjectID(chi.URLParam(r, "projectId")), teamsvc.Request{Operation: "status"})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "TEAM_STATUS_FAILED", "Unable to read project team")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, map[string]json.RawMessage{"result": result})
}

func (c *TeamController) action(w http.ResponseWriter, r *http.Request) {
	if !c.available(w, r) {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 200000)
	var request TeamRequest
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&request); err != nil {
		envelope.WriteAPIError(w, r, 400, "bad_request", "INVALID_JSON", "Invalid team action", nil)
		return
	}
	// Remote workers need project-scoped credentials before they may use the queue.
	if request.Operation == "queue" && requestscope.IsLAN(r.Context()) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "TASK_LOCAL_ONLY", "Task operations require the local daemon", nil)
		return
	}
	if !c.authorize(w, r, request.SessionID, false) {
		return
	}
	arguments, err := json.Marshal(request.Arguments)
	if err != nil {
		envelope.WriteAPIError(w, r, 400, "bad_request", "INVALID_JSON", "Invalid team arguments", nil)
		return
	}
	result, err := c.Svc.Execute(r.Context(), domain.ProjectID(chi.URLParam(r, "projectId")), teamsvc.Request{Operation: request.Operation, SessionID: request.SessionID, Arguments: arguments})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "TEAM_ACTION_FAILED", "Team action failed")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, map[string]json.RawMessage{"result": result})
}

func (c *TeamController) hook(w http.ResponseWriter, r *http.Request) {
	if !c.available(w, r) || !c.authorize(w, r, chi.URLParam(r, "id"), true) {
		return
	}
	var request TeamHookRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 10000)).Decode(&request); err != nil {
		envelope.WriteAPIError(w, r, 400, "bad_request", "INVALID_JSON", "Invalid hook event", nil)
		return
	}
	switch request.Event {
	case "SessionStart", "UserPromptSubmit", "PostToolUse", "Stop":
	default:
		envelope.WriteAPIError(w, r, 400, "validation", "TEAM_EVENT_INVALID", "Unknown team hook event", nil)
		return
	}
	result, err := c.Svc.Hook(r.Context(), domain.SessionID(chi.URLParam(r, "id")), request.Event, request.LaunchID)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "TEAM_HOOK_FAILED", "Team mailbox hook failed")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, map[string]json.RawMessage{"result": result})
}

func (c *TeamController) authorize(w http.ResponseWriter, r *http.Request, sessionID string, hook bool) bool {
	if requestscope.IsLAN(r.Context()) {
		// A paired device can act as Principal. Agent identity and lifecycle
		// callbacks originate on the project host.
		if !hook && sessionID == "" && requestscope.CredentialFrom(r.Context()).Kind == requestscope.CredentialDevice {
			return true
		}
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "TEAM_DEVICE_REQUIRED", "Team requests from a paired device must use Principal identity", nil)
		return false
	}
	if c.Credentials == nil || c.Credentials.Valid(sessionID, r.Header.Get(teamcredential.Header)) {
		return true
	}
	envelope.WriteAPIError(w, r, http.StatusUnauthorized, "unauthorized", "TEAM_CREDENTIAL_REQUIRED", "A matching team credential is required", nil)
	return false
}
