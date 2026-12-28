package chatflow

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Handoff retains the desktop chat contract.
//
// controllerHandoff is the controller's dispatch gate. Keeping the lifecycle in
// one state avoids invalid combinations such as "handoff=true, drain=false"
// meaning either an interrupt transition or an idle branch mutation.
type Handoff uint8

// Desktop chat values retain their existing identities.
const (
	HandoffNone Handoff = iota
	HandoffDrain
	HandoffInterrupt
	HandoffIdleBranch
	HandoffHibernate
)

// QueueStop retains the cutoff and optional agent scope of a Stop.
type QueueStop struct {
	Cutoff  time.Time
	Harness domain.AgentHarness
}

// QueuedSwitchInterrupted retains the desktop chat contract.
//
// queuedSwitchInterrupted is why a message sent to another agent failed when the
// chat moved to another interface before its switch could run.
const QueuedSwitchInterrupted = "The chat moved before this message could switch agents. Send it again."

// QueuedClientIDs retains the desktop chat contract.
//
// queuedClientIDs returns the client message ids of a claimed queued batch.
func QueuedClientIDs(batch []domain.QueuedTurn) []string {
	ids := make([]string, 0, len(batch)+1)
	for _, q := range batch {
		ids = append(ids, q.ClientMessageID)
	}
	return ids
}

type batchInputError struct {
	turnID string
	cause  error
}

// InvalidBatchInput attributes invalid queued input to its source turn.
func InvalidBatchInput(turnID string, cause error) error {
	return batchInputError{turnID: turnID, cause: cause}
}

// Error retains the desktop refusal identity.
func (e batchInputError) Error() string { return fmt.Sprintf("queued turn %s: %v", e.turnID, e.cause) }

// Unwrap retains the desktop chat contract.
func (e batchInputError) Unwrap() error { return e.cause }

// InvalidBatchTurn reads the source turn from an invalid-batch error.
func InvalidBatchTurn(err error) (string, bool) {
	var target batchInputError
	if errors.As(err, &target) {
		return target.turnID, true
	}
	return "", false
}

// DrainStore claims and settles durable queued batches.
type DrainStore interface {
	CancelQueuedTurns(context.Context, string, time.Time, time.Time, domain.AgentHarness) error
	ListQueuedBatch(context.Context, string, int) ([]QueuedTurn, error)
	ClaimQueuedBatch(context.Context, string, bool, int, time.Time) ([]QueuedTurn, error)
	SettleTurnByID(context.Context, string, domain.TurnState, string, time.Time) error
	FailQueuedBatch(context.Context, string, []string, string, time.Time, bool) error
}

// DrainState captures the controller gates and pending queue stops.
type DrainState struct {
	PauseDrain bool
	Stops      []*QueueStop
	Busy       bool
	Handoff    Handoff
}

// DrainOperations supplies queue readiness and delivery effects.
type DrainOperations struct {
	Begin            func(bool) DrainState
	RemoveStop       func(*QueueStop)
	Refresh          func(bool) bool
	WaitingForResume func(context.Context) bool
	QueueHeld        func(context.Context) (bool, error)
	Blocked          func(context.Context) error
	DropStale        func(context.Context)
	UserFirst        func(context.Context) bool
	OrderUserFirst   func(context.Context)
	PrepareSwitch    func(QueuedTurn) bool
	Switch           func()
	CancelDisabled   func(context.Context, []QueuedTurn) (bool, error)
	BatchInput       func(context.Context, []QueuedTurn, *Message) (Message, error)
	Dispatch         func(context.Context, string, Message, time.Time, bool, []string, []string) (Turn, error)
	Now              func() time.Time
}

// Drainer applies desktop queue-draining rules.
type Drainer struct {
	Scope      Scope
	Store      DrainStore
	Operations DrainOperations
	Logger     *slog.Logger
}

// Drain claims queued work only when its gates permit dispatch.
func (d Drainer) Drain(ctx context.Context, allowDispatch bool, limit int, checkEndpointRefresh bool) error {
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	state := d.Operations.Begin(allowDispatch)
	pauseDrain, stops, busy, handoff := state.PauseDrain, state.Stops, state.Busy, state.Handoff

	if busy || pauseDrain {
		// Something already claimed the agent, or SwitchAndContinue is holding the
		// queue until the replacement turn is dispatched ahead of it.
		return nil
	}

	for _, stop := range stops {
		if err := d.Store.CancelQueuedTurns(ctx, d.Scope.ConversationID, stop.Cutoff, d.Operations.Now(), stop.Harness); err != nil {
			d.Logger.Error("failed to cancel queued turns", "session", d.Scope.SessionID, "error", err)
			return err
		}
		d.Operations.RemoveStop(stop)
		allowDispatch = true
	}
	if handoff != HandoffNone && handoff != HandoffDrain {
		return nil
	}
	if checkEndpointRefresh && handoff == HandoffNone && d.Operations.Refresh(allowDispatch) {
		return nil
	}
	if !allowDispatch || d.Operations.WaitingForResume(ctx) {
		return nil
	}
	if held, err := d.Operations.QueueHeld(ctx); err != nil || held {
		return err
	}
	// The provider cannot take a prompt while a rollback is unsettled. Queued work
	// waits for it rather than being claimed and failed; asking again here, at the
	// next drain, is also what lets the provider settle the rollback.
	if err := d.Operations.Blocked(ctx); err != nil {
		d.Logger.Info("chat: queued messages wait for an unsettled rollback", "session", d.Scope.SessionID, "error", err)
		return nil
	}

	// A message queued behind a long turn may no longer apply; drop those
	// before anything is claimed for dispatch.
	d.Operations.DropStale(ctx)
	userFirst := limit == 0 && d.Operations.UserFirst(ctx)
	if userFirst {
		d.Operations.OrderUserFirst(ctx)
	}

	take := limit
	var preview []domain.QueuedTurn
	var previewMsg ports.ChatUserMessage
	for {
		var err error
		preview, err = d.Store.ListQueuedBatch(ctx, d.Scope.ConversationID, limit)
		if errors.Is(err, domain.ErrNoQueuedTurn) {
			return nil
		}
		if err != nil {
			return err
		}
		if !d.Operations.PrepareSwitch(preview[0]) {
			return nil
		}

		if preview[0].ProviderSwitchJSON != "" {
			// The message was sent to another agent. A chat that is moving to another
			// interface cannot switch agents on the way, so the message fails where
			// the user can send it again.
			if handoff == HandoffDrain || d.Operations.Switch == nil {
				if err := d.Store.SettleTurnByID(ctx, preview[0].TurnID, domain.TurnStateFailed, QueuedSwitchInterrupted, d.Operations.Now()); err != nil {
					return err
				}
				continue
			}
			d.Operations.Switch()
			return nil
		}
		if limit == 0 {
			preview = preview[:DrainRun(preview)]
			if userFirst {
				preview = preview[:UserRun(preview)]
			}
			take = len(preview)
		}
		if cancelled, err := d.Operations.CancelDisabled(ctx, preview); err != nil {
			return err
		} else if cancelled {
			continue
		}
		previewMsg, err = d.Operations.BatchInput(ctx, preview, nil)
		if err != nil {
			if id, ok := InvalidBatchTurn(err); ok {
				if settleErr := d.Store.SettleTurnByID(ctx, id, domain.TurnStateFailed, err.Error(), d.Operations.Now()); settleErr != nil {
					return settleErr
				}
				continue
			}
			return err
		}
		break
	}
	batch, err := d.Store.ClaimQueuedBatch(ctx, d.Scope.ConversationID, true, take, d.Operations.Now())
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		return nil
	}
	if err != nil {
		return err
	}
	msg := previewMsg
	if !slices.Equal(preview, batch) {
		msg, err = d.Operations.BatchInput(ctx, batch, nil)
		if err != nil {
			if failErr := d.Store.FailQueuedBatch(context.WithoutCancel(ctx), d.Scope.ConversationID,
				QueuedBatchIDs(batch), err.Error(), d.Operations.Now(), false); failErr != nil {
				return errors.Join(err, failErr)
			}
			return err
		}
	}
	followers := QueuedBatchIDs(batch[1:])
	if _, err := d.Operations.Dispatch(ctx, batch[0].TurnID, msg, d.Operations.Now(), true, followers, QueuedClientIDs(batch)); err != nil {
		d.Logger.Error("failed to dispatch queued batch", "session", d.Scope.SessionID,
			"firstTurn", batch[0].TurnID, "count", len(batch), "error", err)
		return err
	}
	return nil
}
