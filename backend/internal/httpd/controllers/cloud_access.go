package controllers

import (
	"context"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

// maxCloudBodyBytes fits a 100 KiB request with every character escaped.
const maxCloudBodyBytes = 1 << 20

// CloudAccessStore keeps which Cloud sessions the owner let use this computer.
type CloudAccessStore interface {
	AskCloudAccess(ctx context.Context, ask domain.CloudAccessRequest) (domain.CloudAccessState, error)
	WaitingCloudAccess(ctx context.Context) ([]domain.CloudAccessRequest, error)
	AnswerCloudAccess(ctx context.Context, sessionID, outsideFeedback string, state domain.CloudAccessState) (bool, error)
}

// CloudAccessController asks the owner of this computer before a Cloud session uses it.
type CloudAccessController struct{ Store CloudAccessStore }

// Register mounts the routes. The LAN listener blocks /cloud-access-requests, so only this computer answers.
func (c *CloudAccessController) Register(r chi.Router) {
	r.Post("/cloud-access", c.check)
	r.Get("/cloud-access-requests", c.list)
	r.Post("/cloud-access-requests/{cloudSessionId}", c.answer)
}

func (c *CloudAccessController) check(w http.ResponseWriter, r *http.Request) {
	if c.Store == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/cloud-access")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxCloudBodyBytes)
	var in CheckCloudAccessRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	origin, ok := cloudOrigin(w, r, in.Origin)
	if !ok || !cloudAccessAllowed(w, r, c.Store, origin, in.Origin, in.Request) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (c *CloudAccessController) list(w http.ResponseWriter, r *http.Request) {
	if c.Store == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/cloud-access-requests")
		return
	}
	requests, err := c.Store.WaitingCloudAccess(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CloudAccessRequestsResponse{Requests: requests})
}

func (c *CloudAccessController) answer(w http.ResponseWriter, r *http.Request) {
	if c.Store == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/cloud-access-requests/{cloudSessionId}")
		return
	}
	var in AnswerCloudAccessRequest
	if err := decodeJSONStrict(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	state := domain.CloudAccessDenied
	if in.Allow {
		state = domain.CloudAccessAllowed
	}
	found, err := c.Store.AnswerCloudAccess(r.Context(), chi.URLParam(r, "cloudSessionId"), in.OutsideFeedback, state)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if !found {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "CLOUD_ACCESS_NOT_WAITING", "This request has changed or was already answered. Check it again.", nil)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func cloudOrigin(w http.ResponseWriter, r *http.Request, in CloudSpawnOrigin) (domain.CloudOrigin, bool) {
	origin := domain.CloudOrigin{SessionID: strings.TrimSpace(in.SessionID), Name: strings.TrimSpace(in.Name), ProjectName: strings.TrimSpace(in.ProjectName)}
	if origin.SessionID == "" || utf8.RuneCountInString(origin.SessionID) > 128 || utf8.RuneCountInString(in.OrgID) > 128 || utf8.RuneCountInString(in.OutsideFeedback) > 128 || utf8.RuneCountInString(origin.Name) > 200 || utf8.RuneCountInString(origin.ProjectName) > 200 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CLOUD_ORIGIN_INVALID", "origin.sessionId is required; it, origin.orgId and origin.outsideFeedback are 128 characters or fewer; origin.name and origin.projectName are 200 or fewer", nil)
		return domain.CloudOrigin{}, false
	}
	origin.Name = domain.CapSingleLine(domain.SanitizeShownText(origin.Name), 200)
	origin.ProjectName = domain.CapSingleLine(domain.SanitizeShownText(origin.ProjectName), 200)
	return origin, true
}

// cloudAccessAllowed reports whether the owner let this Cloud session in. If not, it asks and writes the refusal.
func cloudAccessAllowed(w http.ResponseWriter, r *http.Request, store CloudAccessStore, origin domain.CloudOrigin, in CloudSpawnOrigin, request string) bool {
	request = strings.TrimSpace(request)
	if len(request) > maxPromptLen {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "PROMPT_TOO_LONG", "Prompt must be 100 KiB or fewer", nil)
		return false
	}
	state, err := store.AskCloudAccess(r.Context(), domain.CloudAccessRequest{
		SessionID: origin.SessionID, OrgID: strings.TrimSpace(in.OrgID), Name: origin.Name, ProjectName: origin.ProjectName, Request: domain.SanitizeShownText(request),
		OutsideFeedback: in.OutsideFeedback, AskedAt: time.Now().UTC(),
	})
	switch {
	case err != nil:
		envelope.WriteError(w, r, err)
	case state == domain.CloudAccessAllowed:
		return true
	case state == domain.CloudAccessDenied:
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "validation", "CLOUD_ACCESS_DENIED",
			"The owner didn't let this Cloud session use this computer. Do the work without it.", nil)
	default:
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "validation", "CLOUD_ACCESS_WAITING",
			"Orchestrator is asking the owner to let this Cloud session use this computer. End your turn now: you get a message when they answer, and can then run this command again.", nil)
	}
	return false
}
