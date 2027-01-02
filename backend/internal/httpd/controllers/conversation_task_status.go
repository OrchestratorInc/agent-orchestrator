package controllers

import (
	"net/http"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

// TaskStatusFunc reads a task as `ao task status` does, through root as r's caller.
type TaskStatusFunc func(r *http.Request, root http.Handler, sessionID, turn string) (domain.TaskStatus, error)

func (c *ConversationsController) taskStatus(w http.ResponseWriter, r *http.Request) {
	if c.Tasks == nil || c.Root == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/sessions/{sessionId}/task")
		return
	}
	status, err := c.Tasks(r, c.Root, string(sessionID(r)), r.URL.Query().Get("turn"))
	if err != nil {
		var api interface{ APIError() (int, string, string) }
		if !errors.As(err, &api) {
			envelope.WriteAPIError(w, r, http.StatusBadGateway, "bad_gateway", "TASK_STATUS_UNREADABLE", err.Error(), nil)
			return
		}
		status, code, message := api.APIError()
		envelope.WriteAPIError(w, r, status, strings.ReplaceAll(strings.ToLower(http.StatusText(status)), " ", "_"), code, message, nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, TaskStatusResponse(status))
}
