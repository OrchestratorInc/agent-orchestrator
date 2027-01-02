package controllers

import (
	"context"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

// goalPath is the chat goal route, named in 501 replies.
const goalPath = "/api/v1/sessions/{sessionId}/conversation/goal"

// conversationGoalService is the chat service's goal surface. It is optional so
// a service without it answers 501 instead of failing to build.
type conversationGoalService interface {
	Goal(ctx context.Context, session domain.SessionID) (*ports.ChatGoal, error)
	StartGoal(ctx context.Context, session domain.SessionID, objective string, tokenBudget *int64) (ports.ChatGoal, error)
	SetGoalStatus(ctx context.Context, session domain.SessionID, status ports.ChatGoalStatus) (ports.ChatGoal, error)
	ClearGoal(ctx context.Context, session domain.SessionID) error
}

// ConversationGoal is a chat's long-running goal.
type ConversationGoal struct {
	Objective string `json:"objective"`
	// Status is active or paused when the user set it; blocked, usage_limited,
	// budget_limited and complete are the agent's own verdicts.
	Status          string `json:"status" enum:"active,paused,blocked,usage_limited,budget_limited,complete"`
	TokenBudget     *int64 `json:"tokenBudget,omitempty"`
	TokensUsed      int64  `json:"tokensUsed"`
	TimeUsedSeconds int64  `json:"timeUsedSeconds"`
	UpdatedAt       string `json:"updatedAt,omitempty"`
}

// ConversationGoalResponse says whether the chat's agent can hold a goal and,
// when it holds one, what it is.
type ConversationGoalResponse struct {
	Supported bool              `json:"supported"`
	Goal      *ConversationGoal `json:"goal,omitempty"`
}

// StartConversationGoalRequest gives a chat a new active goal.
type StartConversationGoalRequest struct {
	Objective string `json:"objective"`
	// TokenBudget caps the tokens the goal may use; omitted means no limit.
	TokenBudget *int64 `json:"tokenBudget,omitempty"`
}

// SetConversationGoalStatusRequest pauses or resumes a chat's goal.
type SetConversationGoalStatusRequest struct {
	Status string `json:"status" enum:"active,paused"`
}

func (c *ConversationsController) goalService(w http.ResponseWriter, r *http.Request, method string) (conversationGoalService, bool) {
	svc, ok := c.Svc.(conversationGoalService)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, method, goalPath)
		return nil, false
	}
	return svc, true
}

// goal serves the chat's goal. An agent without goals answers 200 with
// supported false, so the chat view hides the feature instead of reporting it
// broken.
func (c *ConversationsController) goal(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.goalService(w, r, http.MethodGet)
	if !ok {
		return
	}
	goal, err := svc.Goal(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")))
	if errors.Is(err, chatsvc.ErrGoalsUnsupported) {
		envelope.WriteJSON(w, http.StatusOK, ConversationGoalResponse{})
		return
	}
	if err != nil {
		writeConversationError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, conversationGoalResponse(goal))
}

// startGoal replaces the chat's goal with a new active one. The agent starts
// working on it in turns of its own, which arrive on the timeline.
func (c *ConversationsController) startGoal(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.goalService(w, r, http.MethodPost)
	if !ok {
		return
	}
	var req StartConversationGoalRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	goal, err := svc.StartGoal(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), req.Objective, req.TokenBudget)
	if err != nil {
		writeGoalError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, conversationGoalResponse(&goal))
}

// setGoalStatus pauses or resumes the chat's goal.
func (c *ConversationsController) setGoalStatus(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.goalService(w, r, http.MethodPatch)
	if !ok {
		return
	}
	var req SetConversationGoalStatusRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	goal, err := svc.SetGoalStatus(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")), ports.ChatGoalStatus(req.Status))
	if err != nil {
		writeGoalError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, conversationGoalResponse(&goal))
}

// clearGoal removes the chat's goal.
func (c *ConversationsController) clearGoal(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.goalService(w, r, http.MethodDelete)
	if !ok {
		return
	}
	if err := svc.ClearGoal(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId"))); err != nil {
		writeGoalError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ConversationGoalResponse{Supported: true})
}

func writeGoalError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, chatsvc.ErrGoalObjectiveRequired),
		errors.Is(err, chatsvc.ErrGoalObjectiveTooLong),
		errors.Is(err, chatsvc.ErrGoalBudgetInvalid),
		errors.Is(err, chatsvc.ErrGoalStatusInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CHAT_GOAL_INVALID", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrGoalsUnsupported):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_GOALS_UNSUPPORTED", "this chat's agent cannot hold a goal", nil)
	default:
		writeConversationError(w, r, err)
	}
}

func conversationGoalResponse(goal *ports.ChatGoal) ConversationGoalResponse {
	out := ConversationGoalResponse{Supported: true}
	if goal == nil {
		return out
	}
	dto := ConversationGoal{
		Objective:       goal.Objective,
		Status:          string(goal.Status),
		TokensUsed:      goal.TokensUsed,
		TimeUsedSeconds: int64(goal.TimeUsed / time.Second),
	}
	if goal.TokenBudget != nil {
		budget := *goal.TokenBudget
		dto.TokenBudget = &budget
	}
	if !goal.UpdatedAt.IsZero() {
		dto.UpdatedAt = goal.UpdatedAt.UTC().Format(time.RFC3339)
	}
	out.Goal = &dto
	return out
}
