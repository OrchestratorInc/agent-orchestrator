package chatflow

import (
	"context"
	"encoding/json"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// PromoteQueuedTurnResult attributes a durable queue item to the running turn
// that absorbed it.
type PromoteQueuedTurnResult struct {
	SourceTurnID   string
	ProviderTurnID string
	ActivityID     string
}

// PromotionCompletionStore persists the outcome of reserved queued guidance.
type PromotionCompletionStore interface {
	ReleaseQueuedTurnPromotion(context.Context, string, string) error
	SettleTurnByID(context.Context, string, TurnState, string, time.Time) error
	CompleteQueuedTurnPromotion(context.Context, string, string, string, Activity, time.Time) error
}

// PromotionStore reserves queued messages and records their destination.
type PromotionStore interface {
	PromotionCompletionStore
	TurnByID(ctx context.Context, turnID string) (Turn, error)
	NextQueuedTurn(ctx context.Context, conversationID string) (QueuedTurn, error)
	ReserveQueuedTurnForPromotion(ctx context.Context, conversationID, turnID string, now time.Time) (QueuedTurn, error)
}

// PromotionCompleter settles guidance delivered by an asynchronous adapter.
type PromotionCompleter struct {
	ConversationID string
	Store          PromotionCompletionStore
	Operations     PromotionOperations
	Logger         *slog.Logger
}

// PromotionPlan retains a reserved queued message and its delivery input.
type PromotionPlan struct {
	Message         Message
	ProviderMessage Message
	Target          string
	TurnID          string
	SentAt          time.Time
	AnswerEdited    bool
}

// PromotionOperations supplies active-turn facts and promotion effects.
type PromotionOperations struct {
	Handoff          func() bool
	ResetsContext    func(string) bool
	Busy             func() bool
	Supported        func() bool
	Target           func(context.Context) (string, bool)
	UserFirst        func(context.Context) bool
	AnswerEdited     func(context.Context, string) (bool, error)
	Instructions     func(context.Context, Message) Message
	AppendNote       func(string, string) string
	Images           func(Message) Message
	Excerpts         func(Message) Message
	WaitingForResume func(context.Context) bool
	Blocked          func(context.Context) error
	BatchInput       func(context.Context, []QueuedTurn, *Message) (Message, error)
	ReleaseHold      func(context.Context) error
	Drain            func(context.Context, bool) error
	SwitchAccepted   func() bool
	Deliver          func(context.Context, string, Message) (TurnRef, error)
	Now              func() time.Time
	NewID            func() string
}

// Promoter applies desktop queued-message promotion rules.
type Promoter struct {
	ConversationID string
	Store          PromotionStore
	Operations     PromotionOperations
	Logger         *slog.Logger
}

// Promote prepares, delivers and settles one queued message.
func (p Promoter) Promote(ctx context.Context, turnID, note string) (PromoteQueuedTurnResult, error) {
	plan, result, ready, err := p.Prepare(ctx, turnID, note)
	if err != nil || !ready {
		return result, err
	}
	ref, err := p.Operations.Deliver(ctx, plan.Target, plan.ProviderMessage)
	return p.Complete(ctx, plan, ref, err)
}

// Prepare reserves guidance before any provider delivery.
func (p Promoter) Prepare(ctx context.Context, turnID, note string) (PromotionPlan, PromoteQueuedTurnResult, bool, error) {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	if p.Operations.Handoff() {
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, ErrControllerHandoff
	}

	source, err := p.Store.TurnByID(ctx, turnID)
	if err != nil {
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, err
	}
	if source.ConversationID != p.ConversationID {
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, errors.Errorf("%w: %s", domain.ErrNoConversationTurn, turnID)
	}
	if source.State != domain.TurnStateQueued {
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
	}

	if p.Operations.ResetsContext(source.ProviderSwitchJSON) {
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, errors.Errorf("%w: this message must wait for a fresh session", ErrSteerUnsupported)
	}

	if !p.Operations.Busy() {
		result, err := p.StartQueue(ctx, turnID)
		return PromotionPlan{}, result, false, err
	}

	ok := p.Operations.Supported()
	if !ok {
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, ErrSteerUnsupported
	}
	target, ok := p.Operations.Target(ctx)
	if !ok {
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, ErrNoActiveTurn
	}
	queued, err := p.Store.ReserveQueuedTurnForPromotion(ctx, p.ConversationID, turnID, p.Operations.Now())
	if err != nil {
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, errors.Errorf("%w: %s: %w", ErrTurnNotQueued, turnID, err)
	}
	// Only the user's own queued words can be promoted: typed messages, and
	// user-authored content AO relayed as automation (Browser annotations).
	if queued.Origin != domain.MessageOriginHuman && !queued.AuthoredByUser {
		p.release(ctx, turnID)
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
	}
	var content []ports.ChatContent
	if queued.DeliveryContentJSON != "" {
		if err := json.Unmarshal([]byte(queued.DeliveryContentJSON), &content); err != nil {
			p.release(ctx, turnID)
			return PromotionPlan{}, PromoteQueuedTurnResult{}, false, errors.Errorf("decode queued chat content: %w", err)
		}
	}
	msg := ports.ChatUserMessage{
		Text: queued.Text, Content: content, Origin: queued.Origin,
		AuthoredByUser: queued.AuthoredByUser, ClientMessageID: queued.ClientMessageID,
		SenderDisplayName: queued.SenderDisplayName,
		SenderHost:        queued.SenderHost,
	}
	edited, err := p.Operations.AnswerEdited(ctx, queued.ClientMessageID)
	if err != nil {
		p.release(ctx, turnID)
		return PromotionPlan{}, PromoteQueuedTurnResult{}, false, err
	}
	providerMessage := p.Operations.Instructions(ctx, msg)
	providerMessage.Text = p.Operations.AppendNote(providerMessage.Text, note)
	providerMessage = p.Operations.Images(p.Operations.Excerpts(providerMessage))
	sentAt := p.Operations.Now()
	return PromotionPlan{Message: msg, ProviderMessage: providerMessage, Target: target, TurnID: turnID, SentAt: sentAt, AnswerEdited: edited}, PromoteQueuedTurnResult{}, true, nil
}

// Complete settles a prepared delivery from its provider result.
func (p Promoter) Complete(ctx context.Context, plan PromotionPlan, ref TurnRef, err error) (PromoteQueuedTurnResult, error) {
	return p.completer().Complete(ctx, plan, ref, err)
}

func (p Promoter) completer() PromotionCompleter {
	return PromotionCompleter{ConversationID: p.ConversationID, Store: p.Store, Operations: p.Operations, Logger: p.Logger}
}
func (p Promoter) release(ctx context.Context, id string) { p.completer().release(ctx, id) }

// Complete settles a prepared delivery from its provider result.
func (p PromotionCompleter) Complete(ctx context.Context, plan PromotionPlan, ref TurnRef, err error) (PromoteQueuedTurnResult, error) {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	msg, providerMessage, target, turnID, sentAt, edited := plan.Message, plan.ProviderMessage, plan.Target, plan.TurnID, plan.SentAt, plan.AnswerEdited

	if err != nil {
		classified := Classify(err)
		switch {
		case errors.Is(err, ports.ErrChatNoSteerableTurn):
			p.release(ctx, turnID)
			return PromoteQueuedTurnResult{}, ErrNoActiveTurn
		case errors.Is(err, ports.ErrChatTurnNotSteerable):
			p.release(ctx, turnID)
			return PromoteQueuedTurnResult{}, errors.Errorf("%w: %w", ErrTurnNotSteerable, err)
		case errors.Is(err, ports.ErrChatSteerContentUnsupported):
			p.release(ctx, turnID)
			return PromoteQueuedTurnResult{}, errors.Errorf("%w: %w", ErrSteerContentUnsupported, err)
		case errors.Is(classified, ErrProviderRefused):
			p.release(ctx, turnID)
			return PromoteQueuedTurnResult{}, classified
		default:
			return PromoteQueuedTurnResult{}, p.settleUncertain(ctx, turnID,
				errors.Errorf("steer queued turn %s: %w", turnID, err))
		}
	}
	landed := ref.ProviderTurnID
	if landed == "" {
		landed = target
	}
	activityID := p.Operations.NewID()
	activity, err := MakeSteerActivity(activityID, msg, turnID, SteerProviderInput{
		Text: providerMessage.Text, Content: providerMessage.Content, SourceTurnIDs: []string{turnID}, SentAt: sentAt, Taken: ref.Taken,
		AnswerEdited: edited,
	})
	if err != nil {
		return PromoteQueuedTurnResult{}, p.settleUncertain(ctx, turnID, err)
	}
	if err := p.Store.CompleteQueuedTurnPromotion(
		ctx, p.ConversationID, turnID, landed, activity, p.Operations.Now()); err != nil {
		return PromoteQueuedTurnResult{}, p.settleUncertain(ctx, turnID, err)
	}
	return PromoteQueuedTurnResult{
		SourceTurnID: turnID, ProviderTurnID: landed, ActivityID: activityID,
	}, nil
}

func (p PromotionCompleter) release(ctx context.Context, turnID string) {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	if releaseErr := p.Store.ReleaseQueuedTurnPromotion(
		context.WithoutCancel(ctx), p.ConversationID, turnID); releaseErr != nil {
		p.Logger.Error("failed to release queued turn promotion", "turn", turnID, "error", releaseErr)
	}
}
func (p PromotionCompleter) settleUncertain(ctx context.Context, turnID string, cause error) error {
	if p.Logger == nil {
		p.Logger = slog.Default()
	}

	// A transport error commonly cancels the request context after the provider
	// may already have accepted the steer. The durable safety transition must
	// survive that cancellation or the source remains visibly queued forever.
	settleCtx := context.WithoutCancel(ctx)
	reason := ErrPromotionUncertain.Error()
	if p.Operations.UserFirst(settleCtx) {
		reason = UndeliveredReason
	}
	if settleErr := p.Store.SettleTurnByID(
		settleCtx, turnID, domain.TurnStateFailed, reason, p.Operations.Now()); settleErr != nil {
		p.Logger.Error("failed to settle uncertain queued turn promotion",
			"turn", turnID, "cause", cause, "error", settleErr)
	}
	return errors.Errorf("%w: %w", ErrPromotionUncertain, cause)
}

// StartQueue starts the selected front item when no turn is active.
//
// startQueueLocked sends the next queued turn when no turn is running, so there
// is nothing to steer into. The queue then waits only because nothing started it:
// a failed turn holds it, or nothing has been sent since. It starts the queue the
// way sending a new message would, by releasing that hold and draining.
func (p Promoter) StartQueue(ctx context.Context, turnID string) (PromoteQueuedTurnResult, error) {
	next, err := p.Store.NextQueuedTurn(ctx, p.ConversationID)
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
	}
	if err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	if next.TurnID != turnID {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotNextQueued, turnID)
	}
	if next.Origin != domain.MessageOriginHuman && !next.AuthoredByUser {
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s", ErrTurnNotQueued, turnID)
	}
	// A drain would wait here and leave the message for later, so refuse it, as a
	// send does, while the queue is still held.
	if p.Operations.WaitingForResume(ctx) {
		return PromoteQueuedTurnResult{}, ErrControllerHandoff
	}
	if err := p.Operations.Blocked(ctx); err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	// A drain skips a message it cannot send and starts the next one. The user chose
	// this one, so check it while the queue is still held.
	if _, err := p.Operations.BatchInput(ctx, []domain.QueuedTurn{next}, nil); err != nil {
		if _, invalid := InvalidBatchTurn(err); !invalid {
			return PromoteQueuedTurnResult{}, err
		}
		if settleErr := p.Store.SettleTurnByID(ctx, turnID, domain.TurnStateFailed, err.Error(), p.Operations.Now()); settleErr != nil {
			return PromoteQueuedTurnResult{}, settleErr
		}
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s: %w", ErrTurnNotQueued, turnID, err)
	}
	if err := p.Operations.ReleaseHold(ctx); err != nil {
		return PromoteQueuedTurnResult{}, errors.Errorf("release held queue: %w", err)
	}
	if err := p.Operations.Drain(ctx, true); err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	sent, err := p.Store.TurnByID(ctx, turnID)
	if err != nil {
		return PromoteQueuedTurnResult{}, err
	}
	switch sent.State {
	case domain.TurnStateQueued:
		// The drain can leave the queue to an agent switch, a refresh of the agent or the
		// cleanup of a stopped turn, which sends this message once it is done.
		accepted := p.Operations.SwitchAccepted()
		if !accepted {
			return PromoteQueuedTurnResult{}, ErrNoActiveTurn
		}
	case domain.TurnStateFailed, domain.TurnStateCancelled:
		// The drain settled this message instead of sending it.
		return PromoteQueuedTurnResult{}, errors.Errorf("%w: %s %s", ErrTurnNotQueued, turnID, sent.State)
	}
	return PromoteQueuedTurnResult{SourceTurnID: turnID, ProviderTurnID: sent.ProviderTurnID}, nil
}
