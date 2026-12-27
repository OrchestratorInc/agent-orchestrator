package ports

import (
	"context"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// ErrChatGoalsUnsupported reports a provider build without thread goals.
var ErrChatGoalsUnsupported = errors.New("this agent version has no goals")

// ChatGoalStatus is where a thread's goal stands.
type ChatGoalStatus string

// The goal statuses a provider reports. Only active and paused are the user's
// to set; the rest are the provider's own verdicts.
const (
	// ChatGoalActive means the provider keeps working toward the goal, starting
	// turns of its own while it is idle.
	ChatGoalActive ChatGoalStatus = "active"
	// ChatGoalPaused keeps the goal without the provider working on it.
	ChatGoalPaused ChatGoalStatus = "paused"
	// ChatGoalBlocked means the provider stopped because it needs something it
	// cannot get by itself.
	ChatGoalBlocked ChatGoalStatus = "blocked"
	// ChatGoalUsageLimited means the account ran out of usage.
	ChatGoalUsageLimited ChatGoalStatus = "usage_limited"
	// ChatGoalBudgetLimited means the goal used its whole token budget.
	ChatGoalBudgetLimited ChatGoalStatus = "budget_limited"
	// ChatGoalComplete means the provider judged the objective done.
	ChatGoalComplete ChatGoalStatus = "complete"
)

// ChatGoal is a thread's long-running goal and what it has used so far.
type ChatGoal struct {
	Objective string
	Status    ChatGoalStatus
	// TokenBudget is nil when the goal has no limit.
	TokenBudget *int64
	TokensUsed  int64
	TimeUsed    time.Duration
	UpdatedAt   time.Time
}

// ChatGoalKeeper reads and changes a thread's goal: an objective the provider
// keeps working toward across turns it starts itself, until the goal is
// complete, paused, cleared or out of budget.
type ChatGoalKeeper interface {
	// Goal is the thread's goal, or nil when it has none.
	Goal(ctx context.Context) (*ChatGoal, error)
	// StartGoal replaces any goal with a new active one. A nil budget is no limit.
	StartGoal(ctx context.Context, objective string, tokenBudget *int64) (ChatGoal, error)
	// SetGoalStatus pauses or resumes the current goal.
	SetGoalStatus(ctx context.Context, status ChatGoalStatus) (ChatGoal, error)
	// ClearGoal removes the goal.
	ClearGoal(ctx context.Context) error
}
