package controllers

import (
	"net/http"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// TaskStatusFunc reads a Chat session's task the way `ao task status` does,
// through root as r's caller. turn is a turn id, "first", or "latest" ("").
type TaskStatusFunc func(r *http.Request, root http.Handler, sessionID, turn string) (domain.TaskStatus, error)

func (c *ConversationsController) taskStatus(w http.ResponseWriter, r *http.Request) {
	if c.Tasks == nil || c.Root == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/sessions/{sessionId}/task")
		return
	}
	status, err := c.Tasks(r, c.Root, string(sessionID(r)), r.URL.Query().Get("turn"))
	if err != nil {
		var api interface{ APIStatus() (int, string) }
		if !errors.As(err, &api) {
			envelope.WriteAPIError(w, r, http.StatusBadGateway, "bad_gateway", "TASK_STATUS_UNREADABLE", err.Error(), nil)
			return
		}
		code, name := api.APIStatus()
		envelope.WriteAPIError(w, r, code, strings.ReplaceAll(strings.ToLower(http.StatusText(code)), " ", "_"), name, err.Error(), nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, TaskStatusResponse(status))
}
