package controllers

import (
	"cmp"
	"context"
	"net/http"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	tasksvc "github.com/aoagents/agent-orchestrator/backend/internal/service/task"
)

// TaskStatusReader derives a Chat session's task status.
type TaskStatusReader interface {
	Status(ctx context.Context, id domain.SessionID, turn string) (tasksvc.Status, error)
}

func (c *ConversationsController) taskStatus(w http.ResponseWriter, r *http.Request) {
	if c.Tasks == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/sessions/{sessionId}/task")
		return
	}
	status, err := c.Tasks.Status(r.Context(), sessionID(r), cmp.Or(r.URL.Query().Get("turn"), tasksvc.TurnLatest))
	switch {
	case errors.Is(err, tasksvc.ErrSessionNotFound):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "SESSION_NOT_FOUND", "session not found", nil)
		return
	case errors.Is(err, tasksvc.ErrNotChat):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "SESSION_MODE_MISMATCH", "task status covers Chat sessions; this is a terminal session", nil)
		return
	case err != nil:
		writeConversationError(w, r, err)
		return
	}
	out := TaskStatusResponse{
		SessionID: status.SessionID, TurnID: status.TurnID, Status: status.State, Phase: status.Phase,
		Reason: status.Reason, FailureCode: status.FailureCode, Reply: status.Reply, Asks: status.Asks, FailedWorker: status.FailedWorker,
		Workers: make([]TaskWorkerResponse, len(status.Workers)), Watch: status.Watch,
	}
	for i, w := range status.Workers {
		out.Workers[i] = TaskWorkerResponse{SessionID: w.SessionID, Harness: string(w.Harness), Status: w.State, Reason: w.Reason, FailureCode: w.FailureCode, Asks: w.Asks}
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}
