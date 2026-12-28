package chatflow

import (
	"context"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// SteeringStore reserves and settles durable steering receipts.
type SteeringStore interface {
	SteerDelivery(ctx context.Context, conversationID, clientMessageID string) (domain.ConversationSteerDelivery, bool, error)
	ReserveSteerDelivery(ctx context.Context, conversationID, clientMessageID, requestJSON string, now time.Time) (domain.ConversationSteerDelivery, bool, error)
	RejectSteerDelivery(ctx context.Context, conversationID, clientMessageID string, kind domain.ConversationSteerRejectionKind, message string, now time.Time) error
	ReleaseQueuedBatch(ctx context.Context, conversationID string, turnIDs []string) error
	FailQueuedBatch(ctx context.Context, conversationID string, turnIDs []string, reason string, now time.Time, accepted bool) error
	MarkQueuedBatchStarted(ctx context.Context, conversationID string, turnIDs []string, now time.Time) error
	TurnByProviderID(ctx context.Context, conversationID, providerTurnID string) (domain.ConversationTurn, error)
	RecordProviderInput(ctx context.Context, turnID, text string) error
	CompleteQueuedBatch(ctx context.Context, conversationID string, turnIDs []string, providerTurnID, steerActivityID string, now time.Time) error
	CompleteSteerDelivery(ctx context.Context, conversationID, clientMessageID, providerTurnID string, activity domain.ConversationActivity, now time.Time) error
	CompleteSteerBatchDelivery(ctx context.Context, conversationID, clientMessageID, providerTurnID string, activity domain.ConversationActivity, turnIDs []string, now time.Time) error
	UpsertActivity(ctx context.Context, conversationID, providerTurnID string, activity domain.ConversationActivity, now time.Time) error
}

// SteerPlan holds a reserved delivery until its provider outcome is known.
type SteerPlan struct {
	Message         Message
	ProviderMessage Message
	Target          string
	Batch           []QueuedTurn
	settleFiles     func(bool)
}

// Release settles the attachment hold after delivery.
func (p SteerPlan) Release(keep bool) {
	if p.settleFiles != nil {
		p.settleFiles(keep)
	}
}

// SteeringOperations supplies active-turn facts, content and delivery effects.
type SteeringOperations struct {
	Hydrate        func(context.Context, *Message) error
	State          func() Readiness
	Supported      func() bool
	Target         func(context.Context) (string, bool)
	HoldFiles      func(context.Context, Message) (func(bool), error)
	QueueHeld      func(context.Context) (bool, error)
	UserWaits      func(context.Context) bool
	ClaimBatch     func(context.Context) ([]QueuedTurn, error)
	Instructions   func(context.Context, Message) Message
	Excerpts       func(Message) Message
	FitMessage     func(context.Context, Message) Message
	BatchInput     func(context.Context, []QueuedTurn, *Message) (Message, error)
	Deliver        func(context.Context, string, Message) (TurnRef, error)
	Now            func() time.Time
	NewID          func() string
	Dispatched     func(...string)
	CloseQuestions func(context.Context, Message)
}

// Steering applies desktop direct-steering rules.
type Steering struct {
	Scope      Scope
	Store      SteeringStore
	Operations SteeringOperations
	Logger     *slog.Logger
}

// Steer prepares, delivers and records active-turn guidance.
func (s Steering) Steer(ctx context.Context, msg Message) (SteerResult, error) {
	plan, result, ready, err := s.Prepare(ctx, msg)
	if err != nil || !ready {
		return result, err
	}
	ref, err := s.Operations.Deliver(ctx, plan.Target, plan.ProviderMessage)
	return s.Complete(ctx, plan, ref, err)
}

func (s Steering) rejectPrepared(ctx context.Context, key, request string, refusal durableSteerRefusal) (SteerPlan, SteerResult, bool, error) {
	result, err := s.rejectBeforeDispatch(ctx, key, request, refusal)
	return SteerPlan{}, result, false, err
}

type durableSteerRefusal struct {
	kind           domain.ConversationSteerRejectionKind
	cause          error
	reserveContext string
	persistContext string
}

func (s Steering) rejectBeforeDispatch(
	ctx context.Context,
	clientMessageID, requestJSON string,
	refusal durableSteerRefusal,
) (SteerResult, error) {
	if clientMessageID == "" {
		return SteerResult{}, refusal.cause
	}
	delivery, created, err := s.Store.ReserveSteerDelivery(
		ctx, s.Scope.ConversationID, clientMessageID, requestJSON, s.Operations.Now())
	if err != nil {
		return SteerResult{}, errors.Errorf("%w: %s: %w",
			ErrSteerDeliveryUncertain, refusal.reserveContext, err)
	}
	if !created {
		return ReplaySteerDelivery(delivery, requestJSON)
	}
	if err := s.Store.RejectSteerDelivery(
		context.WithoutCancel(ctx), s.Scope.ConversationID, clientMessageID,
		refusal.kind, refusal.cause.Error(), s.Operations.Now()); err != nil {
		return SteerResult{}, errors.Errorf("%w: %s: %w",
			ErrSteerDeliveryUncertain, refusal.persistContext, err)
	}
	return SteerResult{}, refusal.cause
}

// Prepare reserves guidance before any provider delivery.
func (s Steering) Prepare(ctx context.Context, msg Message) (SteerPlan, SteerResult, bool, error) {
	if s.Logger == nil {
		s.Logger = slog.Default()
	}

	requestJSON, err := EncodeSteerDeliveryRequest(msg)
	if err != nil {
		return SteerPlan{}, SteerResult{}, false, err
	}
	if msg.ClientMessageID != "" {
		delivery, found, loadErr := s.Store.SteerDelivery(
			ctx, s.Scope.ConversationID, msg.ClientMessageID)
		if loadErr != nil {
			return SteerPlan{}, SteerResult{}, false, errors.Errorf("%w: load prior result: %w",
				ErrSteerDeliveryUncertain, loadErr)
		}
		if found {
			result, err := ReplaySteerDelivery(delivery, requestJSON)
			return SteerPlan{}, result, false, err
		}
	}
	excerpted := len(msg.Excerpts) > 0
	if err := s.Operations.Hydrate(ctx, &msg); err != nil {
		return SteerPlan{}, SteerResult{}, false, err
	}
	if s.Operations.State().Handoff {
		return s.rejectPrepared(ctx, msg.ClientMessageID, requestJSON,
			durableSteerRefusal{
				kind:           domain.ConversationSteerRejectedInterfaceTransition,
				cause:          ErrControllerHandoff,
				reserveContext: "reserve interface-transition refusal",
				persistContext: "persist interface-transition refusal",
			})
	}
	ok := s.Operations.Supported()
	if !ok {
		return s.rejectPrepared(ctx, msg.ClientMessageID, requestJSON,
			durableSteerRefusal{
				kind:           domain.ConversationSteerRejectedUnsupported,
				cause:          ErrSteerUnsupported,
				reserveContext: "reserve unsupported result",
				persistContext: "persist unsupported result",
			})
	}

	turn, ok := s.Operations.Target(ctx)
	if !ok {
		// Nothing is in flight. Reusing the interrupt sentinel keeps one code for
		// "there is no turn" across every command that needs one; the endpoint says
		// what to do about it.
		return s.rejectPrepared(ctx, msg.ClientMessageID, requestJSON,
			durableSteerRefusal{
				kind:           domain.ConversationSteerRejectedNoActiveTurn,
				cause:          ErrNoActiveTurn,
				reserveContext: "reserve refusal",
				persistContext: "persist no-active-turn refusal",
			})
	}
	// Only provider dispatch can give an unrecorded steer ownership of
	// staged files. A failed look-up or reservation must leave them releasable.
	var settleFiles func(bool)
	prepared := false
	if msg.UploadedFiles {
		settle, holdErr := s.Operations.HoldFiles(ctx, msg)
		if holdErr != nil {
			return SteerPlan{}, SteerResult{}, false, holdErr
		}
		settleFiles = settle
		defer func() {
			if !prepared {
				settle(false)
			}
		}()
	}
	if msg.ClientMessageID != "" {
		delivery, created, reserveErr := s.Store.ReserveSteerDelivery(
			ctx, s.Scope.ConversationID, msg.ClientMessageID, requestJSON, s.Operations.Now())
		if reserveErr != nil {
			return SteerPlan{}, SteerResult{}, false, errors.Errorf("%w: reserve delivery: %w",
				ErrSteerDeliveryUncertain, reserveErr)
		}
		if !created {
			result, err := ReplaySteerDelivery(delivery, requestJSON)
			return SteerPlan{}, result, false, err
		}
	}
	held := false
	if !domain.UserSentMessage(NormalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) {
		held, err = s.Operations.QueueHeld(ctx)
		held = held || s.Operations.UserWaits(ctx)
	}
	var batch []domain.QueuedTurn
	if err == nil && !held {
		batch, err = s.Operations.ClaimBatch(ctx)
	}
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		batch = nil
	} else if err != nil {
		return SteerPlan{}, SteerResult{}, false, errors.Errorf("%w: claim pending messages: %w", ErrSteerDeliveryUncertain, err)
	}
	providerMessage := s.Operations.Instructions(ctx, msg)
	if len(batch) == 0 {
		if excerpted {
			providerMessage = s.Operations.Excerpts(providerMessage)
		}
		providerMessage = s.Operations.FitMessage(ctx, providerMessage)
	} else {
		providerMessage, err = s.Operations.BatchInput(ctx, batch, &msg)
		if err != nil {
			if releaseErr := s.Store.ReleaseQueuedBatch(context.WithoutCancel(ctx), s.Scope.ConversationID, QueuedBatchIDs(batch)); releaseErr != nil {
				return SteerPlan{}, SteerResult{}, false, errors.Join(err, releaseErr)
			}
			if msg.ClientMessageID != "" {
				if rejectErr := s.Store.RejectSteerDelivery(context.WithoutCancel(ctx), s.Scope.ConversationID,
					msg.ClientMessageID, domain.ConversationSteerRejectedContentUnsupported, err.Error(), s.Operations.Now()); rejectErr != nil {
					return SteerPlan{}, SteerResult{}, false, errors.Errorf("%w: reject invalid batch: %w", ErrSteerDeliveryUncertain, rejectErr)
				}
			}
			return SteerPlan{}, SteerResult{}, false, err
		}
	}

	prepared = true
	return SteerPlan{Message: msg, ProviderMessage: providerMessage, Target: turn, Batch: batch, settleFiles: settleFiles}, SteerResult{}, true, nil
}

// Complete settles a prepared delivery from its provider result.
func (s Steering) Complete(ctx context.Context, plan SteerPlan, ref TurnRef, err error) (SteerResult, error) {
	if s.Logger == nil {
		s.Logger = slog.Default()
	}

	msg, providerMessage, turn, batch := plan.Message, plan.ProviderMessage, plan.Target, plan.Batch

	keepFiles := true
	defer func() { plan.Release(keepFiles) }()
	if err != nil {
		kind, definitive, refused := ClassifySteerRejection(err)
		if definitive {
			keepFiles = false
			if len(batch) > 0 {
				if releaseErr := s.Store.ReleaseQueuedBatch(context.WithoutCancel(ctx), s.Scope.ConversationID, QueuedBatchIDs(batch)); releaseErr != nil {
					return SteerResult{}, errors.Errorf("%w: release refused batch: %w", ErrSteerDeliveryUncertain, releaseErr)
				}
			}
			if msg.ClientMessageID != "" {
				if rejectErr := s.Store.RejectSteerDelivery(
					context.WithoutCancel(ctx), s.Scope.ConversationID, msg.ClientMessageID,
					kind, refused.Error(), s.Operations.Now()); rejectErr != nil {
					return SteerResult{}, errors.Errorf("%w: persist provider refusal: %w",
						ErrSteerDeliveryUncertain, rejectErr)
				}
			}
			return SteerResult{}, refused
		}
		wrapped := Classify(errors.Errorf("steer turn %s: %w", turn, err))
		if len(batch) > 0 {
			if failErr := s.Store.FailQueuedBatch(context.WithoutCancel(ctx), s.Scope.ConversationID,
				QueuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), s.Operations.Now(), false); failErr != nil {
				s.Logger.Error("failed to settle uncertain steered batch", "error", failErr)
			}
		}
		if msg.ClientMessageID != "" {
			return SteerResult{}, errors.Errorf("%w: %w", ErrSteerDeliveryUncertain, wrapped)
		}
		return SteerResult{}, wrapped
	}

	landed := ref.ProviderTurnID
	if landed == "" {
		landed = turn
	}
	if err := s.Store.MarkQueuedBatchStarted(context.WithoutCancel(ctx), s.Scope.ConversationID, QueuedBatchIDs(batch), s.Operations.Now()); err != nil {
		s.Logger.Error("failed to record steered batch acceptance", "error", err)
	}
	s.Operations.Dispatched(append(QueuedClientIDs(batch), msg.ClientMessageID)...)
	s.Operations.CloseQuestions(context.WithoutCancel(ctx), msg)
	providerInput := SteerProviderInput{
		Text: providerMessage.Text, Content: providerMessage.Content,
		SourceTurnIDs: QueuedBatchIDs(batch),
	}
	if len(batch) > 0 {
		settleCtx := context.WithoutCancel(ctx)
		target, err := s.Store.TurnByProviderID(settleCtx, s.Scope.ConversationID, landed)
		if err == nil && target.ProviderInputText == "" {
			err = s.Store.RecordProviderInput(settleCtx, target.ID, providerMessage.Text)
			providerInput.StoredOnTurn = err == nil
		}
		if err != nil {
			if failErr := s.Store.FailQueuedBatch(context.WithoutCancel(ctx), s.Scope.ConversationID,
				QueuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), s.Operations.Now(), true); failErr != nil {
				s.Logger.Error("failed to settle steered batch with unrecorded provider input", "error", failErr)
			}
			return SteerResult{ProviderTurnID: landed}, errors.Errorf("%w: record steered batch provider input: %w", ErrSteerDeliveryUncertain, err)
		}
	}
	if msg.ClientMessageID == "" {
		activityID, recordErr := s.recordSteer(ctx, landed, msg, providerInput)
		if recordErr != nil {
			if len(batch) > 0 {
				_ = s.Store.FailQueuedBatch(context.WithoutCancel(ctx), s.Scope.ConversationID,
					QueuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), s.Operations.Now(), true)
			}
			// The guidance IS with the agent; only AO's record of it failed. Reporting the
			// error rather than swallowing it, because a steer the timeline never mentions
			// is a conversation whose next answer has no visible cause.
			return SteerResult{ProviderTurnID: landed}, recordErr
		}
		if len(batch) > 0 {
			if err := s.Store.CompleteQueuedBatch(context.WithoutCancel(ctx), s.Scope.ConversationID, QueuedBatchIDs(batch), landed, activityID, s.Operations.Now()); err != nil {
				_ = s.Store.FailQueuedBatch(context.WithoutCancel(ctx), s.Scope.ConversationID,
					QueuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), s.Operations.Now(), true)
				return SteerResult{ProviderTurnID: landed, ActivityID: activityID}, errors.Errorf("%w: complete pending messages: %w", ErrSteerDeliveryUncertain, err)
			}
		}
		return SteerResult{ProviderTurnID: landed, ActivityID: activityID}, nil
	}
	activityID := s.Operations.NewID()
	activity, err := MakeSteerActivity(activityID, msg, "", providerInput)
	if err != nil {
		return SteerResult{}, errors.Errorf("%w: %w", ErrSteerDeliveryUncertain, err)
	}
	var completeErr error
	if len(batch) == 0 {
		completeErr = s.Store.CompleteSteerDelivery(context.WithoutCancel(ctx), s.Scope.ConversationID,
			msg.ClientMessageID, landed, activity, s.Operations.Now())
	} else {
		completeErr = s.Store.CompleteSteerBatchDelivery(context.WithoutCancel(ctx), s.Scope.ConversationID,
			msg.ClientMessageID, landed, activity, QueuedBatchIDs(batch), s.Operations.Now())
	}
	if completeErr != nil {
		if len(batch) > 0 {
			_ = s.Store.FailQueuedBatch(context.WithoutCancel(ctx), s.Scope.ConversationID,
				QueuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), s.Operations.Now(), true)
		}
		return SteerResult{}, errors.Errorf("%w: %w", ErrSteerDeliveryUncertain, completeErr)
	}
	return SteerResult{ProviderTurnID: landed, ActivityID: activityID}, nil
}

// recordSteer writes the guidance onto the turn that took it.
//
// It lands as an activity, not as a message, and the reason is structural rather
// than semantic: a steer joins a turn that is already running, and AO's only durable
// write that can attach to a turn in flight is the activity row. AppendUserMessage
// opens a NEW turn — using it here would mint a second turn row that the drain loop
// would later dispatch as its own turn, sending the user's correction twice. The row
// is tagged `event: "steer"` in its detail so a client can render it as the user's
// own words rather than as a system notice. Cross-session CLI steers additionally
// carry sender metadata so the client can attribute them as automation without
// changing the activity storage model.
//
// The provider's own echo is not the record. It replays the guidance as a
// `userMessage` item on the turn, but the driver drops those: AO records what the
// user said when it accepts the request, and re-emitting the echo would show it
// twice.
func (s Steering) recordSteer(
	ctx context.Context,
	providerTurnID string,
	msg ports.ChatUserMessage,
	providerInput SteerProviderInput,
) (string, error) {
	id := s.Operations.NewID()
	activity, err := MakeSteerActivity(id, msg, "", providerInput)
	if err != nil {
		return "", err
	}
	if err := s.Store.UpsertActivity(ctx, s.Scope.ConversationID, providerTurnID,
		activity, s.Operations.Now()); err != nil {
		return "", errors.Errorf("record steer on turn %s: %w", providerTurnID, err)
	}
	return id, nil
}
