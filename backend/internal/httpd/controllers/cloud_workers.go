package controllers

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudworker"
)

// maxCloudWorkerRequestBytes bounds a request that the daemon holds in memory.
const maxCloudWorkerRequestBytes = 1 << 20

// CloudWorkerService hands workers for Orchestrator Cloud to the desktop app
// (internal/service/cloudworker).
type CloudWorkerService interface {
	Start(ctx context.Context, sessionID string, worker cloudworker.Worker) (cloudworker.Result, error)
	Pending(ctx context.Context, wait time.Duration) []cloudworker.Request
	Answer(id string, result cloudworker.Result) (project string, err error)
}

// CloudWorkersController lets an agent's `ao spawn` start a worker in
// Orchestrator Cloud through the desktop app, which is signed in there. As the
// cloud suggestion routes, these sit under /api/v1/desktop, which the mobile
// LAN listener never serves, and the agent proves its session.
type CloudWorkersController struct {
	Svc          CloudWorkerService
	Sessions     PaneSessionLookup
	Capabilities SessionCapabilityValidator
	// Places takes the reports of the workers that started.
	Places LinkedProjectService
}

// StartCloudWorkerRequest is the worker an agent asks the app for.
type StartCloudWorkerRequest struct {
	ProjectID       string `json:"projectId" minLength:"1"`
	ClientRequestID string `json:"clientRequestId" minLength:"1" maxLength:"200" description:"The same id again joins the first request or returns its result; it never starts a second worker."`
	Prompt          string `json:"prompt"`
	DisplayName     string `json:"displayName,omitempty"`
	Harness         string `json:"harness,omitempty"`
	HarnessAsked    bool   `json:"harnessAsked,omitempty" description:"The caller named the agent, so no other may take its place."`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	ApprovalMode    string `json:"approvalMode,omitempty"`
	RequestedOutput string `json:"requestedOutput,omitempty"`
	Asked           bool   `json:"asked" description:"The user, or their setting, wants the worker in Cloud. Otherwise the app makes no missing place there."`
}

// StartCloudWorkerResponse names the worker's session in Cloud.
type StartCloudWorkerResponse struct {
	SessionID string `json:"sessionId"`
}

// CloudWorkerRequestsQuery is the query of GET /api/v1/desktop/cloud-workers/requests.
type CloudWorkerRequestsQuery struct {
	WaitSeconds *int64 `query:"waitSeconds,omitempty" minimum:"0" maximum:"25" description:"How long to wait for a request when there is none."`
}

// CloudWorkerRequest is a worker the app has to start.
type CloudWorkerRequest struct {
	ID          string `json:"id"`
	SessionID   string `json:"sessionId" description:"The session on this computer that asked."`
	RequestedAt string `json:"requestedAt" format:"date-time"`
	StartCloudWorkerRequest
}

// CloudWorkerRequestsResponse lists the requests without a result, oldest first.
type CloudWorkerRequestsResponse struct {
	Requests []CloudWorkerRequest `json:"requests"`
}

// CloudWorkerRequestIDParam names a request.
type CloudWorkerRequestIDParam struct {
	RequestID string `path:"requestId"`
}

// CloudWorkerResultRequest is the app's answer: sessionId, or code and message.
type CloudWorkerResultRequest struct {
	SessionID string `json:"sessionId,omitempty" maxLength:"200" description:"The worker's session in Cloud."`
	Code      string `json:"code,omitempty" maxLength:"100" description:"Why nothing started."`
	Message   string `json:"message,omitempty" maxLength:"2000"`
	Full      bool   `json:"full,omitempty" description:"The plan has no room for one more worker."`
}

// Register mounts the routes.
func (c *CloudWorkersController) Register(r chi.Router) {
	r.Post("/desktop/cloud-workers/sessions/{sessionId}/requests", c.start)
	r.Get("/desktop/cloud-workers/requests", c.pending)
	r.Post("/desktop/cloud-workers/requests/{requestId}/result", c.answer)
}

func (c *CloudWorkersController) start(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/desktop/cloud-workers/sessions/{sessionId}/requests")
		return
	}
	sessionID := domain.SessionID(chi.URLParam(r, "sessionId"))
	if !authorizeSessionCapability(w, r, c.Sessions, c.Capabilities, sessionID, "CLOUD_WORKER_CAPABILITY_INVALID",
		"A worker in Cloud needs the owning session's capability; run ao spawn from inside that session") {
		return
	}
	var in StartCloudWorkerRequest
	r.Body = http.MaxBytesReader(w, r.Body, maxCloudWorkerRequestBytes)
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	if in.ProjectID == "" || in.ClientRequestID == "" || len(in.ClientRequestID) > 200 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_CLOUD_WORKER", "projectId and a clientRequestId of at most 200 characters are required", nil)
		return
	}
	session, err := c.Sessions.Get(r.Context(), sessionID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if string(session.ProjectID) != in.ProjectID {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PROJECT_NOT_FOUND", "This session is not in that project", nil)
		return
	}
	result, err := c.Svc.Start(r.Context(), string(sessionID), cloudworker.Worker(in))
	switch {
	case errors.Is(err, cloudworker.ErrNoApp):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CLOUD_APP_UNAVAILABLE", "The Orchestrator app is not running, or not signed in to Orchestrator Cloud", nil)
	case errors.Is(err, cloudworker.ErrTooMany):
		envelope.WriteAPIError(w, r, http.StatusTooManyRequests, "too_many_requests", "TOO_MANY_CLOUD_WORKER_REQUESTS", "Too many workers wait for their start in Cloud; try again in a minute", nil)
	case errors.Is(err, cloudworker.ErrUnconfirmed):
		envelope.WriteAPIError(w, r, http.StatusGatewayTimeout, "gateway_timeout", "CLOUD_WORKER_UNCONFIRMED", "The Orchestrator app has not confirmed the worker in Cloud yet; it may have started", nil)
	case err != nil:
		envelope.WriteError(w, r, err)
	case result.SessionID == "":
		var details map[string]any
		if result.Full {
			details = map[string]any{"full": true}
		}
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", result.Code, result.Message, details)
	default:
		envelope.WriteJSON(w, http.StatusOK, StartCloudWorkerResponse{SessionID: result.SessionID})
	}
}

func (c *CloudWorkersController) pending(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/desktop/cloud-workers/requests")
		return
	}
	wait := time.Duration(0)
	if raw := r.URL.Query().Get("waitSeconds"); raw != "" {
		seconds, err := strconv.Atoi(raw)
		wait = time.Duration(seconds) * time.Second
		if err != nil || seconds < 0 || wait > cloudworker.MaxPollWait {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_WAIT", "waitSeconds must be between 0 and 25", nil)
			return
		}
	}
	out := CloudWorkerRequestsResponse{Requests: []CloudWorkerRequest{}}
	for _, req := range c.Svc.Pending(r.Context(), wait) {
		out.Requests = append(out.Requests, CloudWorkerRequest{
			ID: req.ID, SessionID: req.SessionID, RequestedAt: cloudTime(req.RequestedAt), StartCloudWorkerRequest: StartCloudWorkerRequest(req.Worker),
		})
	}
	w.Header().Set("Cache-Control", "no-store")
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *CloudWorkersController) answer(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/desktop/cloud-workers/requests/{requestId}/result")
		return
	}
	var in CloudWorkerResultRequest
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := decodeJSON(r, &in); err != nil {
		writeInvalidJSON(w, r)
		return
	}
	started, refused := in.SessionID != "", in.Code != "" && strings.TrimSpace(in.Message) != ""
	if started == refused || len(in.SessionID) > 200 || len(in.Code) > 100 || len(in.Message) > 2000 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_CLOUD_WORKER_RESULT", "Pass sessionId, or code and message", nil)
		return
	}
	project, err := c.Svc.Answer(chi.URLParam(r, "requestId"), cloudworker.Result(in))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "CLOUD_WORKER_REQUEST_NOT_FOUND", "No such request", nil)
		return
	}
	if started && c.Places != nil {
		// Also when the agent's command has ended: the worker runs all the same.
		// A failure is left to the command, which records it too and warns.
		_ = c.Places.StartedElsewhere(r.Context(), domain.ProjectID(project), domain.SessionRef{Place: domain.PlaceCloud, SessionID: in.SessionID})
	}
	w.WriteHeader(http.StatusNoContent)
}
