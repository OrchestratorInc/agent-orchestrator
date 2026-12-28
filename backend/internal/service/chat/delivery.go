package chat

import (
	"context"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// interruptTurn stops the turn in flight. wanted, when set, is asked last, right before the provider is told to stop.
func (c *Controller) interruptTurn(ctx context.Context, expectedTurnID string, preserveQueue bool, wanted func() bool) error {
	var aimed domain.ConversationTurn
	if expectedTurnID != "" {
		// Answer the common stale case before cancelling forks or withdrawing steers
		// that belong to a later turn. The check is repeated under sendMu below.
		var err error
		if aimed, err = c.stopTarget(ctx, expectedTurnID); err != nil {
			return err
		}
	}
	c.mu.Lock()
	c.interrupts++
	if c.forkCancel != nil {
		c.forkCancel()
	}
	c.mu.Unlock()
	defer func() { c.mu.Lock(); c.interrupts--; c.mu.Unlock() }()
	// A steer waiting for the agent to collect guidance holds sendMu. Withdraw
	// it so Stop does not wait for that steer to time out. Withdrawing also
	// refuses later steers for the turn; a Stop that fails gives them back.
	// A targeted Stop withdraws only from its own turn: if that turn ends and the
	// next starts before this runs, the next turn's steers are not settled.
	var restore func()
	if targeted, ok := c.conv.(ports.ChatTurnSteerWithdrawer); ok && expectedTurnID != "" {
		restore = targeted.WithdrawPendingSteersFor(aimed.ProviderTurnID)
	} else if withdrawer, ok := c.conv.(ports.ChatSteerWithdrawer); ok {
		restore = withdrawer.WithdrawPendingSteers()
	}
	restoreSteering := func() {
		if restore != nil {
			restore()
		}
	}
	// Commit the current batch before Stop settles the turn. The store keeps any
	// later deltas settled while retaining text that arrives during cancellation.
	c.flushDeltas(ctx)
	// Stop's linearization point is the dispatch lock. A Send that acquired the
	// lock first is existing work Stop should cancel; a Send that arrives after
	// this point waits and is therefore post-Stop work that must survive.
	c.sendMu.Lock()
	var target domain.ConversationTurn
	if expectedTurnID != "" {
		// Read again now that dispatch is complete: no turn can start while sendMu
		// is held, so a target still running here is the turn in flight, not one a
		// later turn replaced.
		var err error
		target, err = c.stopTarget(ctx, expectedTurnID)
		if err != nil {
			c.sendMu.Unlock()
			restoreSteering()
			return err
		}
	}
	stop := &queueStop{Cutoff: c.now()}
	if expectedTurnID != "" {
		stop.Harness = c.harness
	}
	if preserveQueue {
		stop = nil
	}
	c.mu.Lock()
	turn := c.pendingTurnID
	if expectedTurnID != "" && target.State == domain.TurnStateQueued && target.ProviderTurnID != turn {
		// A message still waiting in the queue is not the turn in flight. Stopping
		// it must not interrupt the running turn or cancel the rest of the queue;
		// the queued message has its own cancel.
		c.mu.Unlock()
		c.sendMu.Unlock()
		restoreSteering()
		return ErrNoActiveTurn
	}
	if turn != "" && preserveQueue {
		c.daemonStoppedTurn = turn
	} else if turn != "" {
		// Publish the queue cutoff before releasing sendMu. A completion can then
		// win the provider race, but it cannot drain pre-Stop work as if Stop had
		// never happened.
		c.queueStops = append(c.queueStops, stop)
	}
	c.mu.Unlock()

	if turn == "" {
		providerTurnIDs, err := c.store.ListVisibleRunningTurnProviderIDs(ctx, c.conversation.ID)
		if err != nil {
			c.sendMu.Unlock()
			restoreSteering()
			return errors.Errorf("check running turns: %w", err)
		}
		if len(providerTurnIDs) == 0 {
			var dropped int64
			if expectedTurnID != "" && target.State == domain.TurnStateQueued {
				var held bool
				held, err = c.queueHeld(ctx)
				if err == nil && held {
					var queued []domain.QueuedTurn
					queued, err = c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
					if err == nil && !slices.ContainsFunc(queued, func(q domain.QueuedTurn) bool {
						return q.ProviderSwitchJSON != ""
					}) {
						dropped, err = c.store.DropQueuedTurns(ctx, c.conversation.ID, stop.Cutoff, c.now())
					}
				}
			}
			c.sendMu.Unlock()
			if err == nil && dropped == 0 {
				err = ErrNoActiveTurn
			}
			return err
		}
		// The list uses the snapshot's visibility and ordering rules, so its first
		// row is the same running turn whose Working bar the user pressed Stop on.
		providerTurnID := providerTurnIDs[0]
		if expectedTurnID != "" {
			// A targeted Stop settles only work that includes its own turn. If its
			// turn is not among the visible running ones, the Working bar belongs to
			// some other turn, and Stop must not reach it.
			if target.ProviderTurnID == "" || !slices.Contains(providerTurnIDs, target.ProviderTurnID) {
				c.sendMu.Unlock()
				restoreSteering()
				return ErrNoActiveTurn
			}
			providerTurnID = target.ProviderTurnID
		}
		if err := c.conv.Interrupt(ctx, providerTurnID); err != nil &&
			!errors.Is(err, ports.ErrChatNoActiveTurn) {
			c.log.Warn("provider interrupt during reconciliation failed",
				"session", c.sessionID, "turn", providerTurnID, "error", err)
		}
		err = c.reconcileDurableTurnsLocked(ctx, providerTurnID, providerTurnIDs, stop)
		c.sendMu.Unlock()
		return err
	}
	c.sendMu.Unlock()

	// sendMu proved dispatch is complete, but the provider's turn-started event
	// may still be in transit. Wait for this exact turn: if it completes and a
	// post-Stop survivor starts, Stop must not follow ownership to that new turn.
	if !c.awaitTurnAcknowledged(ctx, turn) {
		return nil
	}
	if wanted != nil && !wanted() {
		restoreSteering()
		return errStopNotWanted
	}

	if err := c.conv.Interrupt(ctx, turn); err != nil {
		if errors.Is(err, ports.ErrChatNoActiveTurn) {
			// Serialize durable settlement, memory cleanup, and queue promotion so
			// a message arriving after Stop cannot slip between those steps.
			c.sendMu.Lock()
			defer c.sendMu.Unlock()

			// A committed completion may have won the sendMu race after the
			// provider answered. It already consumed the cutoff and drained the
			// queue, so do not overwrite its terminal state or a successor turn.
			c.mu.Lock()
			stillPending := c.pendingTurnID == turn
			c.mu.Unlock()
			if !stillPending {
				return nil
			}
			providerTurnIDs, listErr := c.store.ListVisibleRunningTurnProviderIDs(ctx, c.conversation.ID)
			if listErr != nil {
				return errors.Errorf("check running turns after provider refusal: %w", listErr)
			}
			return c.reconcileDurableTurnsLocked(ctx, turn, providerTurnIDs, stop)
		}
		// The interrupt did not happen, so the queue it was going to cancel is
		// still the user's to send, and the turn can still be steered.
		c.removeQueueStop(stop)
		restoreSteering()
		return errors.Errorf("interrupt turn %s: %w", turn, err)
	}
	return nil
}
