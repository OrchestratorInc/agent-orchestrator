package codexappserver

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// goalOrigin marks a goal change as the user's own. Codex reads a change with
// no origin as unauthorized by the user, so every change AO sends carries it.
const goalOrigin = "user"

// maxGoalObjective is Codex's own limit on a goal objective, in characters.
const maxGoalObjective = 4000

// goalRecoveryTimeout bounds putting back a goal after a failed replacement,
// which runs even when the caller has gone.
const goalRecoveryTimeout = 5 * time.Second

var _ ports.ChatGoalKeeper = (*conversation)(nil)

// goalState is the thread's goal as Codex last reported it. Codex announces
// every change, its own included, with thread/goal/updated or
// thread/goal/cleared, so after one read the notifications keep it current and
// polling it costs no provider call.
type goalState struct {
	mu    sync.Mutex
	known bool
	goal  *ports.ChatGoal
}

func (g *goalState) read() (*ports.ChatGoal, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.known || g.goal == nil {
		return nil, g.known
	}
	goal := *g.goal
	return &goal, true
}

func (g *goalState) set(goal *ports.ChatGoal) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.known = true
	g.goal = goal
}

// seed stores the first read unless a notification answered first, and
// returns whichever is now cached.
func (g *goalState) seed(goal *ports.ChatGoal) *ports.ChatGoal {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.known {
		g.known = true
		g.goal = goal
	}
	if g.goal == nil {
		return nil
	}
	cached := *g.goal
	return &cached
}

// observeGoal keeps the cached goal in step with Codex. Only the root thread
// counts: a subagent's thread has goals of its own.
func (c *conversation) observeGoal(n notification) {
	switch n.Method {
	case codexproto.MethodThreadGoalUpdated:
		var p codexproto.ThreadGoalUpdatedNotification
		if json.Unmarshal(n.Params, &p) != nil || p.ThreadID != c.threadID {
			return
		}
		goal := chatGoal(p.Goal)
		c.goals.set(&goal)
	case codexproto.MethodThreadGoalCleared:
		var p codexproto.ThreadGoalClearedNotification
		if json.Unmarshal(n.Params, &p) != nil || p.ThreadID != c.threadID {
			return
		}
		c.goals.set(nil)
	}
}

// Goal returns the thread's goal, asking Codex only the first time.
func (c *conversation) Goal(ctx context.Context) (*ports.ChatGoal, error) {
	if goal, known := c.goals.read(); known {
		return goal, nil
	}
	var resp codexproto.ThreadGoalGetResponse
	if err := c.conn.request(ctx, codexproto.MethodThreadGoalGet, map[string]any{"threadId": c.threadID}, &resp); err != nil {
		return nil, goalError(codexproto.MethodThreadGoalGet, err)
	}
	if resp.Goal == nil {
		return c.goals.seed(nil), nil
	}
	goal := chatGoal(*resp.Goal)
	return c.goals.seed(&goal), nil
}

// StartGoal replaces the thread's goal with a new active one. Codex keeps a
// goal's usage when only its objective changes, so an earlier goal is cleared
// first and the new one starts from nothing.
func (c *conversation) StartGoal(ctx context.Context, objective string, tokenBudget *int64) (ports.ChatGoal, error) {
	objective = strings.TrimSpace(objective)
	if objective == "" {
		return ports.ChatGoal{}, refuse("a goal needs an objective")
	}
	if utf8.RuneCountInString(objective) > maxGoalObjective {
		return ports.ChatGoal{}, refuse("a goal objective must be at most %d characters", maxGoalObjective)
	}
	if tokenBudget != nil && *tokenBudget <= 0 {
		return ports.ChatGoal{}, refuse("a goal's token budget must be positive")
	}
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	current, err := c.Goal(ctx)
	if err != nil {
		return ports.ChatGoal{}, err
	}
	if current != nil {
		if err := c.clearGoal(ctx); err != nil {
			return ports.ChatGoal{}, err
		}
	}
	params := map[string]any{
		"threadId":  c.threadID,
		"objective": objective,
		"status":    string(codexproto.ThreadGoalStatusActive),
		"origin":    goalOrigin,
	}
	if tokenBudget != nil {
		params["tokenBudget"] = *tokenBudget
	}
	goal, err := c.setGoal(ctx, params)
	if err != nil && current != nil {
		return ports.ChatGoal{}, c.restoreGoal(ctx, *current, err)
	}
	return goal, err
}

// restoreGoal puts back, paused, the goal StartGoal cleared before its
// replacement failed. Without a reply from Codex the replacement may still
// have been accepted, so Codex is asked first and a goal it holds is kept.
func (c *conversation) restoreGoal(ctx context.Context, previous ports.ChatGoal, cause error) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), goalRecoveryTimeout)
	defer cancel()
	var rpcErr *rpcError
	if !errors.As(cause, &rpcErr) {
		var resp codexproto.ThreadGoalGetResponse
		if err := c.conn.request(ctx, codexproto.MethodThreadGoalGet, map[string]any{"threadId": c.threadID}, &resp); err != nil {
			return errors.Join(errors.Errorf("the previous goal was removed and whether its replacement was set is unknown: %w", err), cause)
		}
		if resp.Goal != nil {
			goal := chatGoal(*resp.Goal)
			c.goals.set(&goal)
			return cause
		}
	}
	params := map[string]any{
		"threadId":  c.threadID,
		"objective": previous.Objective,
		"status":    string(codexproto.ThreadGoalStatusPaused),
		"origin":    goalOrigin,
	}
	if previous.TokenBudget != nil {
		params["tokenBudget"] = *previous.TokenBudget
	}
	if _, err := c.setGoal(ctx, params); err != nil {
		return errors.Join(errors.Errorf("the previous goal was removed and could not be restored: %w", err), cause)
	}
	return cause
}

// SetGoalStatus pauses or resumes the thread's goal. Resuming lets Codex start
// working on it again by itself.
func (c *conversation) SetGoalStatus(ctx context.Context, status ports.ChatGoalStatus) (ports.ChatGoal, error) {
	var native codexproto.ThreadGoalStatus
	switch status {
	case ports.ChatGoalActive:
		native = codexproto.ThreadGoalStatusActive
	case ports.ChatGoalPaused:
		native = codexproto.ThreadGoalStatusPaused
	default:
		return ports.ChatGoal{}, refuse("a goal can only be paused or resumed")
	}
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return c.setGoal(ctx, map[string]any{"threadId": c.threadID, "status": string(native), "origin": goalOrigin})
}

// ClearGoal removes the thread's goal.
func (c *conversation) ClearGoal(ctx context.Context) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	return c.clearGoal(ctx)
}

func (c *conversation) setGoal(ctx context.Context, params map[string]any) (ports.ChatGoal, error) {
	var resp codexproto.ThreadGoalSetResponse
	if err := c.conn.request(ctx, codexproto.MethodThreadGoalSet, params, &resp); err != nil {
		return ports.ChatGoal{}, goalError(codexproto.MethodThreadGoalSet, err)
	}
	goal := chatGoal(resp.Goal)
	c.goals.set(&goal)
	return goal, nil
}

func (c *conversation) clearGoal(ctx context.Context) error {
	if err := c.conn.request(ctx, codexproto.MethodThreadGoalClear, map[string]any{"threadId": c.threadID}, nil); err != nil {
		return goalError(codexproto.MethodThreadGoalClear, err)
	}
	c.goals.set(nil)
	return nil
}

// goalError reports a Codex build without the goal methods as unsupported, and
// anything Codex declined, such as a goal on a thread that cannot hold one, as
// its refusal.
func goalError(method string, err error) error {
	var rpcErr *rpcError
	if errors.As(err, &rpcErr) && rpcErr.Code == -32601 {
		return errors.Join(ports.ErrChatGoalsUnsupported, err)
	}
	return asRefusal(errors.Errorf("%s: %w", method, err))
}

func chatGoal(goal codexproto.ThreadGoal) ports.ChatGoal {
	out := ports.ChatGoal{
		Objective:  goal.Objective,
		Status:     chatGoalStatus(goal.Status),
		TokensUsed: goal.TokensUsed,
		TimeUsed:   time.Duration(goal.TimeUsedSeconds) * time.Second,
	}
	if goal.TokenBudget != nil {
		budget := *goal.TokenBudget
		out.TokenBudget = &budget
	}
	if goal.UpdatedAt > 0 {
		out.UpdatedAt = time.Unix(goal.UpdatedAt, 0).UTC()
	}
	return out
}

func chatGoalStatus(status codexproto.ThreadGoalStatus) ports.ChatGoalStatus {
	switch status {
	case codexproto.ThreadGoalStatusPaused:
		return ports.ChatGoalPaused
	case codexproto.ThreadGoalStatusBlocked:
		return ports.ChatGoalBlocked
	case codexproto.ThreadGoalStatusUsageLimited:
		return ports.ChatGoalUsageLimited
	case codexproto.ThreadGoalStatusBudgetLimited:
		return ports.ChatGoalBudgetLimited
	case codexproto.ThreadGoalStatusComplete:
		return ports.ChatGoalComplete
	default:
		return ports.ChatGoalActive
	}
}
