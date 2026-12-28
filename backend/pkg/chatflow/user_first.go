package chatflow

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// UserPriorityStore reads running work and persists user-first queue order.
type UserPriorityStore interface {
	TurnByID(ctx context.Context, turnID string) (domain.ConversationTurn, error)
	TurnStart(ctx context.Context, conversationID, providerTurnID string) (domain.TurnStart, bool, error)
	UserSteeredTurn(ctx context.Context, turnID string) (bool, error)
	ListQueuedBatch(ctx context.Context, conversationID string, limit int) ([]domain.QueuedTurn, error)
	SteerHold(ctx context.Context, conversationID, turnID string) (domain.SteerHold, error)
	RetryTurnIDForSource(ctx context.Context, conversationID, sourceTurnID string) (string, bool, error)
	ReturnHeldSteers(ctx context.Context, conversationID, turnID string, now time.Time) error
	CancelQueuedTurnByID(ctx context.Context, conversationID, turnID string, now time.Time) error
	ReorderQueuedTurns(ctx context.Context, conversationID string, turnIDs []string) error
}

// UserPriorityOperations supplies controller facts and interruption effects.
type UserPriorityOperations struct {
	Enabled        func(context.Context) bool
	Send           func(context.Context, Message, bool, *Message, []string, []string) (Turn, error)
	PendingTarget  func() string
	Promote        func(context.Context, string, string) (PromoteQueuedTurnResult, error)
	CloseQuestions func(context.Context, Message)
	Watch          func(TurnStart, string, time.Time, bool)
	Preempt        func(context.Context, TurnStart, string, bool) bool
	Now            func() time.Time
}

// UserPriority applies desktop user-first delivery rules.
type UserPriority struct {
	Scope      Scope
	Store      UserPriorityStore
	Operations UserPriorityOperations
	Logger     *slog.Logger
}

// Send records a message before choosing its next delivery step.
//
// sendUserFirstLocked records the message before steering it, so a refused steer leaves it queued rather than lost.
func (p UserPriority) Send(ctx context.Context, msg ports.ChatUserMessage) (domain.ConversationTurn, PromoteQueuedTurnResult, error) {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	since := time.Now()
	turn, err := p.Operations.Send(ctx, msg, true, nil, nil, nil)
	if err != nil || turn.State != domain.TurnStateQueued || msg.Parked {
		return turn, PromoteQueuedTurnResult{}, err
	}
	current, err := p.Store.TurnByID(ctx, turn.ID)
	if err != nil {
		p.Logger.Warn("chat: the user's message stays queued", "session", p.Scope.SessionID, "turn", turn.ID, "error", err)
		return turn, PromoteQueuedTurnResult{}, nil //nolint:nilerr // the message is already saved
	}
	if current.State != domain.TurnStateQueued {
		return current, PromoteQueuedTurnResult{}, nil
	}
	running := p.Operations.PendingTarget()
	if running == "" {
		return turn, PromoteQueuedTurnResult{}, nil
	}
	lead, background := p.BackgroundTurn(ctx, running)
	if msg.QueuedProviderSwitch == "" && p.NextTypedTurn(ctx) == turn.ID {
		note := ""
		if background {
			note = orchestratorv2.UserSteerNote
		}
		promoted, err := p.Operations.Promote(ctx, turn.ID, note)
		switch {
		case err == nil:
			turn.State, turn.ProviderTurnID = domain.TurnStateRunning, promoted.ProviderTurnID
			p.Operations.CloseQuestions(context.WithoutCancel(ctx), msg)
			p.Operations.Watch(lead, turn.ID, since, false)
			return turn, promoted, nil
		case errors.Is(err, ErrPromotionUncertain):
			turn.State, turn.ErrorMessage = domain.TurnStateFailed, UndeliveredReason
			return turn, PromoteQueuedTurnResult{}, nil
		case errors.Is(err, ErrNoActiveTurn):
			return turn, PromoteQueuedTurnResult{}, nil
		}
		p.Logger.Info("chat: the running turn cannot take the user's message", "session", p.Scope.SessionID, "turn", turn.ID, "error", err)
	}
	hold, err := p.Store.SteerHold(ctx, p.Scope.ConversationID, lead.TurnID)
	switch {
	case background && err == nil && !hold.Asking && p.Operations.Preempt(context.WithoutCancel(ctx), lead, turn.ID, true):
	case background || msg.QueuedProviderSwitch == "":
		p.Operations.Watch(lead, turn.ID, since, background)
	}
	return turn, PromoteQueuedTurnResult{}, nil
}

// BackgroundTurn retains the desktop chat contract.
//
// backgroundTurn reports a running turn the user neither started nor steered.
func (p UserPriority) BackgroundTurn(ctx context.Context, providerTurnID string) (domain.TurnStart, bool) {

	lead, found, err := p.Store.TurnStart(ctx, p.Scope.ConversationID, providerTurnID)
	if err != nil || !found || lead.UserSent() {
		return lead, false
	}
	steered, err := p.Store.UserSteeredTurn(ctx, lead.TurnID)
	return lead, err == nil && !steered
}

// NextTypedTurn finds the next queued message authored by the user.
func (p UserPriority) NextTypedTurn(ctx context.Context) string {

	queue, err := p.Store.ListQueuedBatch(ctx, p.Scope.ConversationID, 0)
	if err != nil {
		return ""
	}
	if i := slices.IndexFunc(queue, TypedByUser); i >= 0 {
		return queue[i].TurnID
	}
	return ""
}

// UserWaits reports user work still waiting for the active turn.
func (p UserPriority) UserWaits(ctx context.Context) bool {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	if !p.Operations.Enabled(ctx) {
		return false
	}
	p.SettleRedeliveries(ctx)
	queue, err := p.Store.ListQueuedBatch(ctx, p.Scope.ConversationID, 0)
	return err == nil && slices.ContainsFunc(queue, func(q domain.QueuedTurn) bool { return TypedByUser(q) || ResumesUser(q) })
}

// UsersTurn retains the desktop chat contract.
//
// usersTurn reports a turn the user started, or one that took a message of theirs.
func (p UserPriority) UsersTurn(ctx context.Context, lead domain.TurnStart) (bool, error) {

	if lead.UserSent() {
		return true, nil
	}
	hold, err := p.Store.SteerHold(ctx, p.Scope.ConversationID, lead.TurnID)
	if err != nil || hold.Joined {
		return hold.Joined, err
	}
	turn, err := p.Store.TurnByID(ctx, lead.TurnID)
	if err != nil || turn.RetryOfTurnID == "" {
		return false, err
	}
	return p.Store.UserSteeredTurn(ctx, turn.RetryOfTurnID)
}

// KeepsUserWaiting retains the desktop chat contract.
//
// keepsUserWaiting reports whether the user's message still waits for the running turn, in the queue or unread in it.
func (p UserPriority) KeepsUserWaiting(ctx context.Context, turnID, messageTurnID string) (domain.SteerHold, bool) {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	running, err := p.Store.TurnByID(ctx, turnID)
	if err != nil || running.State != domain.TurnStateRunning {
		return domain.SteerHold{}, false
	}
	hold, err := p.Store.SteerHold(ctx, p.Scope.ConversationID, turnID)
	if err != nil {
		p.Logger.Warn("chat: read what holds the user's message", "session", p.Scope.SessionID, "turn", turnID, "error", err)
		return hold, false
	}
	if slices.Contains(hold.Untaken, messageTurnID) {
		return hold, true
	}
	message, err := p.Store.TurnByID(ctx, messageTurnID)
	return hold, err == nil && message.State == domain.TurnStateQueued
}

// SettleRedeliveries retains the desktop chat contract.
//
// settleRedeliveries cancels a queued redelivery whose turn completed before it could be stopped, and queues the
// user's messages a stopped turn never took.
func (p UserPriority) SettleRedeliveries(ctx context.Context) {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	queue, err := p.Store.ListQueuedBatch(ctx, p.Scope.ConversationID, 0)
	if err != nil {
		return
	}
	for _, q := range queue {
		if TypedByUser(q) || (!ResumesUser(q) && !strings.HasSuffix(q.Text, Redelivered)) {
			continue
		}
		turn, err := p.Store.TurnByID(ctx, q.TurnID)
		if err != nil || turn.RetryOfTurnID == "" {
			continue
		}
		source, err := p.Store.TurnByID(ctx, turn.RetryOfTurnID)
		if err != nil || !source.State.Terminal() {
			continue
		}
		if source.State != domain.TurnStateCompleted {
			if err := p.Store.ReturnHeldSteers(ctx, p.Scope.ConversationID, source.ID, p.Operations.Now()); err != nil {
				p.Logger.Error("chat: queue the user's message again", "session", p.Scope.SessionID, "turn", source.ID, "error", err)
			}
			continue
		}
		if err := p.Store.CancelQueuedTurnByID(ctx, p.Scope.ConversationID, q.TurnID, p.Operations.Now()); err != nil {
			p.Logger.Warn("chat: drop redelivery of a completed turn", "session", p.Scope.SessionID, "turn", q.TurnID, "error", err)
		}
	}
}

// OrderUserFirst retains the desktop chat contract.
//
// orderUserFirst puts the user's messages first, then their earlier requests that those stopped, then background input.
func (p UserPriority) OrderUserFirst(ctx context.Context) {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	p.SettleRedeliveries(ctx)
	queue, err := p.Store.ListQueuedBatch(ctx, p.Scope.ConversationID, 0)
	if err != nil {
		return
	}
	before := QueuedBatchIDs(queue)
	rank := func(q domain.QueuedTurn) int {
		switch {
		case TypedByUser(q):
			return 0
		case ResumesUser(q):
			return 1
		}
		return 2
	}
	slices.SortStableFunc(queue, func(a, b domain.QueuedTurn) int { return rank(a) - rank(b) })
	if after := QueuedBatchIDs(queue); !slices.Equal(before, after) {
		if err := p.Store.ReorderQueuedTurns(ctx, p.Scope.ConversationID, after); err != nil {
			p.Logger.Warn("chat: put the user's messages first", "session", p.Scope.SessionID, "error", err)
		}
	}
}
