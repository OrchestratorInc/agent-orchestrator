package chatflow

import (
	"cmp"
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
	HoldUntakenSteers(ctx context.Context, conversationID, turnID string, now time.Time) error
	RunningTurnPrompt(ctx context.Context, conversationID, turnID string) (domain.RetryPrompt, error)
	AppendRetryUserMessage(ctx context.Context, conversationID string, session domain.SessionID, generation string, msg domain.ConversationMessage, turnID, retryOfTurnID string, now time.Time) (bool, error)
	UndoTurnStop(ctx context.Context, conversationID, turnID string, now time.Time) (bool, error)
	TurnByID(ctx context.Context, turnID string) (domain.ConversationTurn, error)
	TurnStart(ctx context.Context, conversationID, providerTurnID string) (domain.TurnStart, bool, error)
	// UserSteeredTurn reports whether the user's own message joined the turn while it ran, or one it was sent again from.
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
	Background     func(func(context.Context))
	Serialize      func() func()
	Interrupt      func(context.Context, string, bool, func() bool) error
	StopUndone     func()
	HoldLimit      time.Duration
	NewID          func() string
	Enabled        func(context.Context) bool
	Send           func(context.Context, Message, bool, *Message, []string, []string) (Turn, error)
	PendingTarget  func() string
	Promote        func(context.Context, string, string) (PromoteQueuedTurnResult, error)
	CloseQuestions func(context.Context, Message)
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
			p.Watch(lead, turn.ID, since, false)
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
	case background && err == nil && !hold.Asking && p.Preempt(context.WithoutCancel(ctx), lead, turn.ID, true):
	case background || msg.QueuedProviderSwitch == "":
		p.Watch(lead, turn.ID, since, background)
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

// Preempt applies the desktop user-first interruption rules.
//
// preemptLocked queues the running turn's input again before stopping it, so a crash in between loses nothing.
// The user sees what comes of input that was theirs, or that they joined. It reports false when it stops nothing, and
// takes over the watch for the message otherwise.
func (p UserPriority) Preempt(ctx context.Context, lead domain.TurnStart, messageTurnID string, anyStep bool) bool {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	fail := func(err error) bool {
		p.Logger.Error("chat: turn not stopped for the user's message", "session", p.Scope.SessionID, "turn", lead.TurnID, "error", err)
		return false
	}
	if _, stopping, err := p.Store.RetryTurnIDForSource(ctx, p.Scope.ConversationID, lead.TurnID); err != nil || stopping {
		if err != nil {
			fail(err)
		}
		return false
	}
	users, err := p.UsersTurn(ctx, lead)
	if err != nil {
		return fail(err)
	}
	if err := p.Store.HoldUntakenSteers(ctx, p.Scope.ConversationID, lead.TurnID, p.Operations.Now()); err != nil {
		return fail(err)
	}
	wanted := func() bool {
		hold, waiting := p.KeepsUserWaiting(ctx, lead.TurnID, messageTurnID)
		return waiting && !hold.Asking
	}
	if !wanted() {
		p.UndoStop(ctx, lead)
		return false
	}
	prompt, err := p.Store.RunningTurnPrompt(ctx, p.Scope.ConversationID, lead.TurnID)
	if err != nil {
		p.UndoStop(ctx, lead)
		return fail(err)
	}
	turnID := p.Operations.NewID()
	text := strings.TrimSuffix(strings.TrimSuffix(cmp.Or(prompt.ProviderInputText, prompt.Text), Redelivered), Resumed)
	again := domain.ConversationMessage{
		ID:                  p.Operations.NewID(),
		Text:                text + Redelivered,
		Origin:              lead.Origin,
		SenderSessionID:     lead.SenderSessionID,
		ClientMessageID:     RetryClientMessagePrefix + turnID,
		DeliveryContentJSON: prompt.DeliveryContentJSON,
		Continuation:        prompt.Continuation,
	}
	if users {
		again.Text, again.Origin, again.SenderSessionID, again.Continuation = text+Resumed, domain.MessageOriginAutomation, "", true
	}
	if _, err := p.Store.AppendRetryUserMessage(ctx, p.Scope.ConversationID, p.Scope.SessionID, p.Scope.Generation, again, turnID, lead.TurnID, p.Operations.Now()); err != nil {
		p.UndoStop(ctx, lead)
		return fail(err)
	}
	p.Operations.Background(func(backgroundCtx context.Context) {
		err := p.Operations.Interrupt(backgroundCtx, lead.TurnID, true, wanted)
		if err == nil || backgroundCtx.Err() != nil {
			return
		}
		if !errors.Is(err, ErrNoActiveTurn) && !errors.Is(err, ErrTurnAlreadyStopped) && !errors.Is(err, ErrStopNotWanted) {
			p.Logger.Warn("chat: stop turn for the user's message", "session", p.Scope.SessionID, "turn", lead.TurnID, "error", err)
		}
		unlock := p.Operations.Serialize()
		undone := p.UndoStop(backgroundCtx, lead)
		unlock()
		if undone {
			p.Watch(lead, messageTurnID, time.Now(), anyStep)
		}
	})
	return true
}

// UndoStop applies the desktop user-first interruption rules.
//
// undoStopLocked lets a turn that is still running go on as if it had never been asked to stop.
func (p UserPriority) UndoStop(ctx context.Context, lead domain.TurnStart) bool {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	undone, err := p.Store.UndoTurnStop(ctx, p.Scope.ConversationID, lead.TurnID, p.Operations.Now())
	if err != nil {
		p.Logger.Error("chat: undo the stop for the user's message", "session", p.Scope.SessionID, "turn", lead.TurnID, "error", err)
		return false
	}
	if undone {
		p.Operations.StopUndone()
	}
	return undone
}

// Watch applies the desktop user-first interruption rules.
//
// watchUserMessage stops the running turn once one of its tool calls has kept the user's message from the agent past
// the limit, counted from since. anyStep stops it at the limit whatever it is doing. An open approval or question restarts the wait.
func (p UserPriority) Watch(lead domain.TurnStart, messageTurnID string, since time.Time, anyStep bool) {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	limit := p.Operations.HoldLimit
	p.Operations.Background(func(backgroundCtx context.Context) {
		ctx := backgroundCtx
		ticker := time.NewTicker(max(limit/20, time.Millisecond))
		defer ticker.Stop()
		var seen []string
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			hold, waiting := p.KeepsUserWaiting(ctx, lead.TurnID, messageTurnID)
			if !waiting {
				return
			}
			if hold.Asking {
				since, seen = time.Now(), nil
				continue
			}
			before := seen
			seen = hold.Tools
			if time.Since(since) < limit || (!anyStep && !shareTool(before, seen)) {
				continue
			}
			unlock := p.Operations.Serialize()
			hold, waiting = p.KeepsUserWaiting(ctx, lead.TurnID, messageTurnID)
			stop := waiting && !hold.Asking && (anyStep || shareTool(seen, hold.Tools))
			if stop {
				p.Logger.Info("chat: stopping work that holds the user's message", "session", p.Scope.SessionID, "turn", lead.TurnID)
				stop = p.Preempt(ctx, lead, messageTurnID, anyStep)
				since = time.Now()
			}
			unlock()
			if stop || !waiting {
				return
			}
		}
	})
}

func shareTool(a, b []string) bool {
	return slices.ContainsFunc(a, func(id string) bool { return slices.Contains(b, id) })
}
