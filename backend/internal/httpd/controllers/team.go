package controllers

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"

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

// MemoryQuery selects one read-only view of a project's Datashard memory.
type MemoryQuery struct {
	View   string `query:"view" enum:"browse,read,related" description:"browse lists pages, read returns one page, related lists the links of one page."`
	Query  string `query:"query,omitempty" description:"Search text for browse. Empty lists all pages."`
	Scope  string `query:"scope,omitempty" description:"Scope filter for browse."`
	Status string `query:"status,omitempty" description:"Status filter for browse: draft, active, disputed, superseded, archived or all."`
	ID     string `query:"id,omitempty" description:"Memory page ID for read and related."`
	Limit  int    `query:"limit,omitempty" minimum:"1" maximum:"100"`
	Offset int    `query:"offset,omitempty" minimum:"0" description:"Start of the page list for browse, or of the page text for read."`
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
	r.Get("/projects/{projectId}/memory", c.memory)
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

// memory serves the read-only memory browser. It maps three views to fixed
// read operations, so no write operation is reachable through this route.
func (c *TeamController) memory(w http.ResponseWriter, r *http.Request) {
	if !c.available(w, r) {
		return
	}
	// The desktop shows memory to the person at the keyboard. It holds no agent
	// credential, and the loopback listener is unauthenticated by design. This
	// route only reads. A request over the LAN still needs a paired device.
	if requestscope.IsLAN(r.Context()) && !c.authorize(w, r, "", false) {
		return
	}
	query := r.URL.Query()
	arguments := map[string]any{}
	var operation string
	numbers := []string{}
	switch query.Get("view") {
	case "browse":
		operation = "memory-browse"
		arguments["query"], arguments["scope"], arguments["status"] = query.Get("query"), query.Get("scope"), query.Get("status")
		numbers = []string{"limit", "offset"}
	case "read":
		operation, arguments["record_id"] = "memory-read", query.Get("id")
		numbers = []string{"offset"}
	case "related":
		operation, arguments["memory_id"] = "memory-related", query.Get("id")
	default:
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "MEMORY_VIEW_INVALID", "view must be browse, read or related", nil)
		return
	}
	for _, name := range numbers {
		if raw := query.Get(name); raw != "" {
			value, err := strconv.Atoi(raw)
			if err != nil {
				envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "MEMORY_QUERY_INVALID", name+" must be a whole number", nil)
				return
			}
			arguments[name] = value
		}
	}
	encoded, err := json.Marshal(arguments)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid memory query", nil)
		return
	}
	result, err := c.Svc.Execute(r.Context(), domain.ProjectID(chi.URLParam(r, "projectId")), teamsvc.Request{Operation: operation, Arguments: encoded})
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "MEMORY_READ_FAILED", "Unable to read project memory")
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
