package chatflow

import (
	"context"
	"log/slog"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// FallbackStore reads prior delivery outcomes and settles claimed followers.
type FallbackStore interface {
	ReceiptStore
	SteerDelivery(context.Context, string, string) (SteerDelivery, bool, error)
	ReleaseQueuedBatch(context.Context, string, []string) error
	FailQueuedBatch(context.Context, string, []string, string, time.Time, bool) error
}

// FallbackOperations supplies readiness and delivery effects for steer-or-send.
type FallbackOperations struct {
	GoesFirst    func(context.Context, Message) bool
	UserFirst    func(context.Context, Message) (SteerOrSendResult, error)
	QueueHeld    func(context.Context) (bool, error)
	UserWaits    func(context.Context) bool
	Send         func(context.Context, Message, bool, *Message, []string, []string) (Turn, error)
	Target       func(context.Context) (string, bool)
	Steer        func(context.Context, Message) (SteerResult, error)
	NeedsRefresh func() bool
	Blocked      func(context.Context) error
	ClaimBatch   func(context.Context) ([]QueuedTurn, error)
	BatchInput   func(context.Context, []QueuedTurn, *Message) (Message, error)
	Now          func() time.Time
}

// Fallback selects one durable steer-or-send outcome.
type Fallback struct {
	Store          FallbackStore
	ConversationID string
	Operations     FallbackOperations
	Logger         *slog.Logger
}

// SteerOrSend selects and persists one delivery outcome while holding the same
// lock used by ordinary sends and steering.
func (f Fallback) SteerOrSend(
	ctx context.Context,
	msg ports.ChatUserMessage,
	recoverOnly bool,
) (SteerOrSendResult, error) {
	if f.Logger == nil {
		f.Logger = slog.Default()
	}
	if result, done, err := SteerOrSendReceipt(ctx, f.Store, f.ConversationID, msg, recoverOnly); done {
		return result, err
	}

	if f.Operations.GoesFirst(ctx, msg) {
		return f.Operations.UserFirst(ctx, msg)
	}

	if !domain.UserSentMessage(NormalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) {
		if held, err := f.Operations.QueueHeld(ctx); err != nil {
			return SteerOrSendResult{}, err
		} else if held || f.Operations.UserWaits(ctx) {
			turn, err := f.Operations.Send(ctx, msg, true, nil, nil, nil)
			return SteerOrSendResult{Turn: turn}, err
		}
	}

	if _, active := f.Operations.Target(ctx); active {
		steered, err := f.Operations.Steer(ctx, msg)
		if err == nil {
			return SteerOrSendResult{Steered: true, Steer: steered}, nil
		}
		if !errors.Is(err, ErrNoActiveTurn) {
			return SteerOrSendResult{}, err
		}
	}
	if f.Operations.NeedsRefresh() {
		turn, err := f.Operations.Send(ctx, msg, true, nil, nil, nil)
		return SteerOrSendResult{Turn: turn}, err
	}

	// A provider that cannot take a prompt now, such as one with a rollback
	// unsettled, refuses this send before the queue is claimed: the queued
	// messages never reached it, so they stay queued to go once it can.
	if err := f.Operations.Blocked(ctx); err != nil {
		return SteerOrSendResult{}, err
	}
	batch, batchErr := f.Operations.ClaimBatch(ctx)
	if errors.Is(batchErr, domain.ErrNoQueuedTurn) {
		batch = nil
	} else if batchErr != nil {
		return SteerOrSendResult{}, batchErr
	}
	var override *ports.ChatUserMessage
	if len(batch) > 0 {
		combined, composeErr := f.Operations.BatchInput(ctx, batch, &msg)
		if composeErr != nil {
			_ = f.Store.ReleaseQueuedBatch(context.WithoutCancel(ctx), f.ConversationID, QueuedBatchIDs(batch))
			return SteerOrSendResult{}, composeErr
		}
		override = &combined
	}
	turn, err := f.Operations.Send(ctx, msg, false, override, QueuedBatchIDs(batch), QueuedClientIDs(batch))
	if err != nil {
		if len(batch) > 0 {
			if failErr := f.Store.FailQueuedBatch(context.WithoutCancel(ctx), f.ConversationID,
				QueuedBatchIDs(batch), ErrSteerDeliveryUncertain.Error(), f.Operations.Now(), false); failErr != nil {
				f.Logger.Error("failed to settle fallback batch", "error", failErr)
			}
		}
		return SteerOrSendResult{}, err
	}
	if turn.ID == "" && len(batch) > 0 {
		if err := f.Store.ReleaseQueuedBatch(context.WithoutCancel(ctx), f.ConversationID, QueuedBatchIDs(batch)); err != nil {
			return SteerOrSendResult{}, errors.Errorf("release batch after duplicate send: %w", err)
		}
	}
	return SteerOrSendResult{Turn: turn}, nil
}

// SteerOrSendReceipt replays a durable result without contacting the provider.
func SteerOrSendReceipt(
	ctx context.Context,
	st FallbackStore,
	conversationID string,
	msg ports.ChatUserMessage,
	recoverOnly bool,
) (SteerOrSendResult, bool, error) {
	if turn, found, err := SentMessageReceipt(ctx, st, conversationID, msg, recoverOnly); found || err != nil {
		return SteerOrSendResult{Duplicate: found, Turn: turn}, true, err
	}

	requestJSON, err := EncodeSteerDeliveryRequest(msg)
	if err != nil {
		return SteerOrSendResult{}, true, err
	}
	if delivery, found, err := st.SteerDelivery(
		ctx, conversationID, msg.ClientMessageID,
	); err != nil {
		return SteerOrSendResult{}, true, errors.Errorf("%w: load prior result: %w", ErrSteerDeliveryUncertain, err)
	} else if found {
		replayRequest := requestJSON
		if recoverOnly {
			replayRequest = delivery.RequestJSON
		}
		steered, replayErr := ReplaySteerDelivery(delivery, replayRequest)
		if replayErr == nil {
			return SteerOrSendResult{Steered: true, Duplicate: true, Steer: steered}, true, nil
		}
		if !errors.Is(replayErr, ErrNoActiveTurn) || recoverOnly {
			return SteerOrSendResult{}, true, replayErr
		}
	}
	if recoverOnly {
		return SteerOrSendResult{}, true, ErrMessageNotReceived
	}
	return SteerOrSendResult{}, false, nil
}
