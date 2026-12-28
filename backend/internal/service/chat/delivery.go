package chat

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// followerClientIDs are the client message ids of the queued followers, which
// the provider's acceptance reports along with msg's (see reportDispatched).
func (c *Controller) sendLocked(
	ctx context.Context,
	msg ports.ChatUserMessage,
	queueWhenBusy bool,
	providerOverride *ports.ChatUserMessage,
	followers []string,
	followerClientIDs []string,
) (domain.ConversationTurn, error) {
	if msg.ClientPayloadHash == "" {
		var err error
		msg.ClientPayloadHash, err = clientPayloadHash(msg)
		if err != nil {
			return domain.ConversationTurn{}, err
		}
	}
	c.mu.Lock()
	handoff := c.handoff != controllerHandoffNone
	pauseDrain := c.pauseDrainForSwitch
	c.mu.Unlock()
	if handoff || c.waitingForResume(ctx) {
		return domain.ConversationTurn{}, ErrControllerHandoff
	}
	// A retry of a message AO already recorded gets its usual answer; anything
	// new is refused here, before it is recorded, while the provider cannot
	// take it. sendMu, held here, is what a rollback holds too.
	if msg.ClientMessageID == "" || !messageAlreadyRecorded(ctx, c.store, c.conversation.ID, msg.ClientMessageID) {
		if err := c.sendBlocked(ctx); err != nil {
			return domain.ConversationTurn{}, err
		}
	}

	// Bind retries to the client request before adding durable continuation context.
	var err error
	msg, err = c.prepareContinuation(ctx, msg)
	if err != nil {
		return domain.ConversationTurn{}, err
	}

	now := c.now()
	turnID := c.newID()
	queuedAhead := false
	if queueWhenBusy && !c.busy() {
		if _, err := c.store.NextQueuedTurn(ctx, c.conversation.ID); err == nil {
			queuedAhead = true
		} else if !errors.Is(err, domain.ErrNoQueuedTurn) {
			return domain.ConversationTurn{}, err
		}
		if !queuedAhead && !domain.UserSentMessage(normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) {
			if queuedAhead, err = c.queueHeld(ctx); err != nil {
				return domain.ConversationTurn{}, err
			}
		}
	}
	// A message sent to another agent waits in the queue even with nothing running:
	// drain runs its switch first.
	waitsForSwitch := queueWhenBusy && msg.QueuedProviderSwitch != "" && c.reviewID == ""
	needsRefresh := queueWhenBusy && c.needsEndpointRefresh()
	shouldQueue := queueWhenBusy && (c.busy() || queuedAhead || waitsForSwitch || msg.Parked || pauseDrain || needsRefresh)
	markedSending := false
	if !shouldQueue {
		c.setSendingTurn(turnID)
		markedSending = true
	}
	dispatched := false
	// The marker outlives a send that dispatched, but not one that did not. A failed
	// insert, a duplicate, a queued row or a dispatch error leaves no running turn,
	// and a stale marker would report a still-queued row as running.
	defer func() {
		if markedSending && !dispatched {
			c.clearSendingTurn(turnID)
		}
	}()
	// Queued messages may run on a different provider. Keep native input for
	// that decision, while immediate file-only prompts stay readable on rollback.
	if !shouldQueue {
		msg = c.providerImages(msg)
	}
	deliveryContent := ""
	if len(msg.Content) > 0 {
		encoded, err := json.Marshal(msg.Content)
		if err != nil {
			return domain.ConversationTurn{}, errors.Errorf("encode chat delivery content: %w", err)
		}
		deliveryContent = string(encoded)
	}
	record := domain.ConversationMessage{
		ID:                  c.newID(),
		Text:                msg.Text,
		Origin:              normalizeOrigin(msg.Origin),
		ClientMessageID:     msg.ClientMessageID,
		ClientPayloadHash:   msg.ClientPayloadHash,
		DeliveryContentJSON: deliveryContent,
		SenderSessionID:     msg.SenderSessionID,
		SenderProjectID:     msg.SenderProjectID,
		SenderDisplayName:   msg.SenderDisplayName,
		SenderHost:          msg.SenderHost,
		AuthoredByUser:      msg.AuthoredByUser,
		SpawnOpeningPrompt:  msg.SpawnOpeningPrompt,
		Continuation:        msg.Continuation,
		InteractionAt:       msg.InteractionAt,
		ExpectedOwnerID:     msg.ExpectedOwnerID,
	}
	if waitsForSwitch {
		record.ProviderSwitchJSON = msg.QueuedProviderSwitch
	}

	var created bool
	if c.reviewID == "" {
		created, err = c.store.AppendUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, record, turnID, now)
	} else {
		created, err = c.store.AppendReviewUserMessage(ctx, c.conversation.ID, c.sessionID, c.reviewID, c.generation, record, turnID, now)
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("record user message: %w", err)
	}
	if !created {
		// Already delivered under this client message id. Returning the empty turn
		// signals "nothing new happened" without claiming a second dispatch.
		c.log.Debug("duplicate chat send ignored",
			"session", c.sessionID, "clientMessageId", msg.ClientMessageID)
		return domain.ConversationTurn{}, nil
	}

	// Intake is durable. Clear the handoff under sendMu so a fast completion
	// can drain the next batch even while the switch call reads its result.
	c.pendingResume = nil
	if shouldQueue {
		// AppendUserMessage wrote it as queued, which is exactly where it belongs
		// until the running turn ends. drain picks it up from there.
		c.mu.Lock()
		c.log.Info("chat send queued behind busy controller",
			"session", c.sessionID, "clientMessageId", msg.ClientMessageID, "turn", turnID,
			"pendingTurn", c.pendingTurnID, "compactionPending", c.compactionPending, "state", c.state)
		c.mu.Unlock()
		queuedTurn := domain.ConversationTurn{
			ID:                 turnID,
			ConversationID:     c.conversation.ID,
			HandledBySessionID: c.sessionID,
			HandledByReviewID:  c.reviewID,
			State:              domain.TurnStateQueued,
			RequestedAt:        now,
		}
		if (queuedAhead || waitsForSwitch || needsRefresh) && !c.busy() && !msg.Parked {
			if err := c.drainLocked(ctx, true); err != nil {
				return queuedTurn, err
			}
		}
		return queuedTurn, nil
	}

	var providerMessage ports.ChatUserMessage
	if providerOverride != nil {
		providerMessage = *providerOverride
	} else {
		providerMessage = c.fitAgentMessage(ctx, msg)
	}
	turn, err := c.dispatch(ctx, turnID, providerMessage, now, false, followers, append([]string{msg.ClientMessageID}, followerClientIDs...))
	dispatched = err == nil
	return turn, err
}

func (c *Controller) retryTurnLocked(ctx context.Context, turnID string, armVersion *int64, resolution string) (domain.ConversationTurn, error) {
	if c.handoffActive() || c.endpointRefreshActive() {
		return domain.ConversationTurn{}, ErrControllerHandoff
	}

	source, err := c.store.TurnByID(ctx, turnID)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	if source.ConversationID != c.conversation.ID {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", domain.ErrNoConversationTurn, turnID)
	}
	if source.State != domain.TurnStateFailed || source.RolledBackAt != nil {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrTurnNotRetryable, turnID)
	}

	prompt, err := c.store.RetryPrompt(ctx, c.conversation.ID, turnID)
	if errors.Is(err, domain.ErrNoConversationTurn) {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrTurnNotRetryable, turnID)
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("read retry prompt %s: %w", turnID, err)
	}
	if !prompt.ActiveLineage {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrRetryStaleBranch, turnID)
	}
	// An event's prompt (a review comment, a CI failure, an orchestrator message)
	// is sent again as it was, like a human one: a turn it started that failed on
	// a timeout or a dropped connection is otherwise stuck with no way to finish.
	// A limited one resumes through its continuation below instead.
	limitedEvent := prompt.Origin == domain.MessageOriginAutomation && source.UsageLimit != nil
	if prompt.Origin != domain.MessageOriginHuman && prompt.Origin != domain.MessageOriginAutomation {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrTurnNotRetryable, turnID)
	}

	// A dispatch the provider never acknowledged may still have been accepted:
	// settling it failed was AO's safe guess, not a fact about delivery.
	// Re-dispatching such a prompt could run the work twice, which is the one
	// outcome a retry must never have. Refuse until the caller confirms.
	if source.ProviderTurnID == "" {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrRetryDeliveryUncertain, turnID)
	}

	// The replay check comes before the busy check on purpose: returning an
	// already-recorded attempt must stay true even while that attempt runs.
	if existingID, found, lookupErr := c.store.RetryTurnIDForSource(ctx, c.conversation.ID, turnID); lookupErr != nil {
		return domain.ConversationTurn{}, lookupErr
	} else if found {
		existing, existingErr := c.store.TurnByID(ctx, existingID)
		if existingErr != nil {
			return domain.ConversationTurn{}, existingErr
		}
		return existing, nil
	}

	if c.busy() {
		return domain.ConversationTurn{}, ErrTurnRunning
	}
	// A new attempt is refused before it is recorded while the provider cannot
	// take it, so the retry stays available for once it can.
	if err := c.sendBlocked(ctx); err != nil {
		return domain.ConversationTurn{}, err
	}

	relayed := prompt.AuthoredByUser && cmp.Or(prompt.ProviderInputText, prompt.Text) == prompt.Text
	if limitedEvent && !relayed {
		if prompt, err = c.usageLimitEventContinuation(ctx, source); err != nil {
			return domain.ConversationTurn{}, err
		}
	}
	content, err := retryPromptContent(prompt.DeliveryContentJSON, c.Capabilities())
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	if prompt.ProviderInputText != "" {
		prompt.Text = prompt.ProviderInputText
	}
	if err := c.restoreOverflow(ctx, prompt.Text+"\n"+prompt.DeliveryContentJSON); err != nil {
		return domain.ConversationTurn{}, err
	}

	now := c.now()
	newTurnID := c.newID()
	key := retryClientMessagePrefix + newTurnID
	retryMessage := domain.ConversationMessage{
		ID:                  c.newID(),
		Text:                prompt.Text,
		Origin:              prompt.Origin,
		ClientMessageID:     key,
		DeliveryContentJSON: prompt.DeliveryContentJSON,
		Continuation:        prompt.Continuation,
		AuthoredByUser:      prompt.AuthoredByUser,
	}
	var created bool
	if armVersion != nil {
		store, ok := c.store.(usageLimitStore)
		if !ok {
			return domain.ConversationTurn{}, ErrUsageLimitAutoResumeInvalid
		}
		created, err = store.AppendAutoResumeRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, retryMessage, newTurnID, turnID, *armVersion, now)
	} else if c.reviewID == "" {
		created, err = c.store.AppendRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, retryMessage, newTurnID, turnID, now)
	} else {
		created, err = c.store.AppendReviewRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.reviewID, c.generation, retryMessage, newTurnID, turnID, now)
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("record retried message: %w", err)
	}
	if !created {
		// Lost a race with a concurrent identical click. Report the turn it
		// created rather than opening a second one.
		if existingID, found, lookupErr := c.store.RetryTurnIDForSource(ctx, c.conversation.ID, turnID); lookupErr == nil && found {
			if existing, existingErr := c.store.TurnByID(ctx, existingID); existingErr == nil {
				return existing, nil
			}
		}
		return domain.ConversationTurn{}, ErrTurnNotRetryable
	}
	turn, err := c.dispatch(ctx, newTurnID, ports.ChatUserMessage{
		Text:            prompt.Text,
		Continuation:    prompt.Continuation,
		Content:         content,
		Origin:          prompt.Origin,
		AuthoredByUser:  prompt.AuthoredByUser,
		ClientMessageID: key,
	}, now, false, nil, nil)
	if err == nil {
		c.reportLimitResolved(source, resolution)
	}
	return turn, err
}

func (c *Controller) drainLockedWithOptions(ctx context.Context, allowDispatch bool, limit int, checkEndpointRefresh bool) error {
	c.mu.Lock()
	pauseDrain := c.pauseDrainForSwitch
	stops := slices.Clone(c.queueStops)
	busy := c.pendingTurnID != ""
	if pauseDrain && allowDispatch {
		c.deferredDrainForSwitch = true
	}
	handoff := c.handoff
	c.queuedSwitchAsked = false
	c.mu.Unlock()

	if busy || pauseDrain {
		// Something already claimed the agent, or SwitchAndContinue is holding the
		// queue until the replacement turn is dispatched ahead of it.
		return nil
	}

	for _, stop := range stops {
		if err := c.store.CancelQueuedTurns(ctx, c.conversation.ID, stop.cutoff, c.now(), stop.harness); err != nil {
			c.log.Error("failed to cancel queued turns", "session", c.sessionID, "error", err)
			return err
		}
		c.removeQueueStop(stop)
		allowDispatch = true
	}
	if handoff != controllerHandoffNone && handoff != controllerHandoffInterfaceDrain {
		return nil
	}
	if checkEndpointRefresh && handoff == controllerHandoffNone && c.requestEndpointRefreshLocked(allowDispatch) {
		return nil
	}
	if !allowDispatch || c.waitingForResume(ctx) {
		return nil
	}
	if held, err := c.queueHeld(ctx); err != nil || held {
		return err
	}
	// The provider cannot take a prompt while a rollback is unsettled. Queued work
	// waits for it rather than being claimed and failed; asking again here, at the
	// next drain, is also what lets the provider settle the rollback.
	if err := c.sendBlocked(ctx); err != nil {
		c.log.Info("chat: queued messages wait for an unsettled rollback", "session", c.sessionID, "error", err)
		return nil
	}

	// A message queued behind a long turn may no longer apply; drop those
	// before anything is claimed for dispatch.
	c.dropStaleQueuedAutomation(ctx)
	userFirst := limit == 0 && c.putsUserFirst(ctx)
	if userFirst {
		c.orderUserFirst(ctx)
	}

	take := limit
	var preview []domain.QueuedTurn
	var previewMsg ports.ChatUserMessage
	for {
		var err error
		preview, err = c.store.ListQueuedBatch(ctx, c.conversation.ID, limit)
		if errors.Is(err, domain.ErrNoQueuedTurn) {
			return nil
		}
		if err != nil {
			return err
		}
		c.mu.Lock()
		c.queuedSwitchAsked = preview[0].ProviderSwitchJSON != ""
		if c.stopCleanups > 0 {
			c.queuedSwitchDeferred = true
			c.mu.Unlock()
			return nil
		}
		c.mu.Unlock()
		if preview[0].ProviderSwitchJSON != "" {
			// The message was sent to another agent. A chat that is moving to another
			// interface cannot switch agents on the way, so the message fails where
			// the user can send it again.
			if handoff == controllerHandoffInterfaceDrain || c.queuedSwitch == nil {
				if err := c.store.SettleTurnByID(ctx, preview[0].TurnID, domain.TurnStateFailed, queuedSwitchInterrupted, c.now()); err != nil {
					return err
				}
				continue
			}
			c.queuedSwitch(c.sessionID)
			return nil
		}
		if limit == 0 {
			preview = preview[:drainRun(preview)]
			if userFirst {
				preview = preview[:userRun(preview)]
			}
			take = len(preview)
		}
		if cancelled, err := c.cancelDisabledReviewTurnsInPreview(ctx, preview); err != nil {
			return err
		} else if cancelled {
			continue
		}
		previewMsg, err = c.queuedBatchInput(ctx, preview, nil)
		if err != nil {
			if id, ok := invalidBatchTurn(err); ok {
				if settleErr := c.store.SettleTurnByID(ctx, id, domain.TurnStateFailed, err.Error(), c.now()); settleErr != nil {
					return settleErr
				}
				continue
			}
			return err
		}
		break
	}
	batch, err := c.store.ClaimQueuedBatch(ctx, c.conversation.ID, true, take, c.now())
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		return nil
	}
	if err != nil {
		return err
	}
	msg := previewMsg
	if !slices.Equal(preview, batch) {
		msg, err = c.queuedBatchInput(ctx, batch, nil)
		if err != nil {
			if failErr := c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
				queuedBatchIDs(batch), err.Error(), c.now(), false); failErr != nil {
				return errors.Join(err, failErr)
			}
			return err
		}
	}
	followers := queuedBatchIDs(batch[1:])
	if _, err := c.dispatch(ctx, batch[0].TurnID, msg, c.now(), true, followers, queuedClientIDs(batch)); err != nil {
		c.log.Error("failed to dispatch queued batch", "session", c.sessionID,
			"firstTurn", batch[0].TurnID, "count", len(batch), "error", err)
		return err
	}
	return nil
}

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
	stop := &queueStop{cutoff: c.now()}
	if expectedTurnID != "" {
		stop.harness = c.harness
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
						dropped, err = c.store.DropQueuedTurns(ctx, c.conversation.ID, stop.cutoff, c.now())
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

// CancelQueuedTurn drops one queue row that has not yet dispatched.
func (c *Controller) CancelQueuedTurn(ctx context.Context, turnID string) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	if c.handoffActive() {
		return ErrControllerHandoff
	}
	return c.store.CancelQueuedTurnByID(ctx, c.conversation.ID, turnID, c.now())
}

// EditQueuedTurn rewrites the durable human prompt for a queued turn.
func (c *Controller) EditQueuedTurn(ctx context.Context, turnID string, edit QueuedMessageEdit) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	delivery, err := queuedEditDelivery(turnID, edit)
	if err != nil {
		return err
	}
	if delivery.ClientMessageID != "" {
		hash, found, err := c.store.QueuedEditDelivery(ctx, c.conversation.ID, delivery.ClientMessageID)
		if err != nil {
			return err
		}
		if found {
			if hash != delivery.RequestHash {
				return domain.ErrQueuedEditDeliveryConflict
			}
			return nil
		}
	}
	if c.handoffActive() {
		return ErrControllerHandoff
	}
	message, err := c.store.QueuedTurnMessage(ctx, c.conversation.ID, turnID)
	if err != nil {
		return err
	}
	if edit.ExpectedRevision != nil && *edit.ExpectedRevision != message.Revision {
		return ErrQueuedEditConflict
	}
	var content []ports.ChatContent
	if message.DeliveryContentJSON != "" {
		if err := json.Unmarshal([]byte(message.DeliveryContentJSON), &content); err != nil {
			return ErrQueuedContentInvalid
		}
	}
	if edit.RetainedContent != nil {
		if edit.ExpectedRevision == nil {
			return ErrQueuedContentInvalid
		}
		// Match conversationContentSummary: text and internal replay context are
		// not exposed as user attachments and must survive attachment removal.
		retained := *edit.RetainedContent
		selected := make([]ports.ChatContent, 0, len(content))
		index, next := 0, 0
		for _, block := range content {
			if block.Type == "text" || ports.IsInternalReplayContent(block) {
				selected = append(selected, block)
				continue
			}
			if next < len(retained) && retained[next] == index {
				selected = append(selected, block)
				next++
			}
			index++
		}
		if next != len(retained) {
			return ErrQueuedContentInvalid
		}
		content = selected
	}
	content = append(content, edit.Content...)
	// Match the native chat upload limits across repeated edits as well as a single request.
	images, imageBytes := 0, 0
	for _, block := range content {
		if block.Type != "image" {
			continue
		}
		images++
		data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(block.Data))
		if err != nil || len(data) > 10<<20 {
			return ErrQueuedContentInvalid
		}
		imageBytes += len(data)
	}
	if images > 8 || imageBytes > 25*1024*1024 {
		return ErrQueuedContentInvalid
	}
	if strings.TrimSpace(edit.Text) == "" && len(content) == 0 {
		return ErrQueuedTurnTextRequired
	}
	encoded := ""
	if len(content) > 0 {
		data, err := json.Marshal(content)
		if err != nil {
			return err
		}
		encoded = string(data)
	}
	return c.store.UpdateQueuedTurnMessage(ctx, c.conversation.ID, turnID,
		edit.Text, encoded, message.Revision, c.now(), delivery)
}

func queuedEditDelivery(turnID string, edit QueuedMessageEdit) (domain.ConversationQueuedEditDelivery, error) {
	if edit.ClientMessageID == "" {
		return domain.ConversationQueuedEditDelivery{}, nil
	}
	data, err := json.Marshal(struct {
		TurnID string
		Edit   QueuedMessageEdit
	}{turnID, edit})
	if err != nil {
		return domain.ConversationQueuedEditDelivery{}, err
	}
	return domain.ConversationQueuedEditDelivery{ClientMessageID: edit.ClientMessageID, RequestHash: fmt.Sprintf("%x", sha256.Sum256(data))}, nil
}

// ReorderQueuedTurns permutes undispatched queue rows without changing their text.
func (c *Controller) ReorderQueuedTurns(ctx context.Context, turnIDs []string) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	if c.handoffActive() {
		return ErrControllerHandoff
	}
	if err := c.store.ReorderQueuedTurns(ctx, c.conversation.ID, turnIDs); err != nil {
		if errors.Is(err, domain.ErrInvalidQueuedTurnOrder) {
			return ErrInvalidQueuedTurnOrder
		}
		return err
	}
	return nil
}

// clientPayloadHash binds a client message ID to the request as received,
// before AO may append worker reports or edit a queued message.
func clientPayloadHash(msg ports.ChatUserMessage) (string, error) {
	if msg.ClientMessageID == "" {
		return "", nil
	}
	content := clientPayloadContent(msg.Content)
	if len(content) == 0 {
		content = nil
	}
	payload, err := json.Marshal(struct {
		Excerpts        []ports.ChatExcerptReference `json:",omitempty"`
		Mentioned       []domain.ProjectID           `json:",omitempty"`
		Text            string
		Content         []ports.ChatContent
		Origin          domain.MessageOrigin
		SenderSessionID string `json:",omitempty"`
		AuthoredByUser  bool
		Continuation    bool `json:",omitempty"`
		Settings        ports.ChatTurnSettings
	}{msg.Excerpts, msg.MentionedProjectIDs, msg.Text, content, normalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser, msg.Continuation, msg.Settings})
	if err != nil {
		return "", errors.Errorf("encode client message payload: %w", err)
	}
	return fmt.Sprintf("%x", sha256.Sum256(payload)), nil
}

// Prompt formatting is server-owned, so changing it must not change the identity
// of the client request. Copy only when normalizing, preserving durable content.
func clientPayloadContent(content []ports.ChatContent) []ports.ChatContent {
	for i, block := range content {
		if block.Type == "file_reference" && block.Text == FileReferenceQuotedPath {
			content = append([]ports.ChatContent(nil), content...)
			for j := i; j < len(content); j++ {
				if content[j].Type == "file_reference" && content[j].Text == FileReferenceQuotedPath {
					content[j].Text = ""
				}
			}
			break
		}
	}
	return content
}

func legacyMessageMatches(existing domain.ConversationMessage, msg ports.ChatUserMessage) bool {
	if existing.Text != msg.Text || existing.Origin != normalizeOrigin(msg.Origin) || existing.Continuation != msg.Continuation {
		return false
	}
	if len(msg.Content) == 0 {
		return existing.DeliveryContentJSON == ""
	}
	content, err := json.Marshal(clientPayloadContent(msg.Content))
	if err != nil {
		return false
	}
	if existing.DeliveryContentJSON == string(content) {
		return true
	}
	if !strings.Contains(existing.DeliveryContentJSON, `"text":"`+FileReferenceQuotedPath+`"`) {
		return false
	}
	var stored []ports.ChatContent
	if json.Unmarshal([]byte(existing.DeliveryContentJSON), &stored) != nil {
		return false
	}
	canonical, err := json.Marshal(clientPayloadContent(stored))
	return err == nil && bytes.Equal(canonical, content)
}

// sentMessageReceipt validates a retry without starting or contacting its provider.
func sentMessageReceipt(ctx context.Context, st Store, conversationID string, msg ports.ChatUserMessage, recoverOnly bool) (domain.ConversationTurn, bool, error) {
	if existing, found, err := st.ConversationMessageByClientID(
		ctx, conversationID, msg.ClientMessageID,
	); err != nil {
		return domain.ConversationTurn{}, false, errors.Errorf("recover sent message: %w", err)
	} else if found {
		if !recoverOnly {
			hash, err := clientPayloadHash(msg)
			if err != nil {
				return domain.ConversationTurn{}, false, err
			}
			if existing.ClientPayloadHash != "" {
				if existing.ClientPayloadHash != hash {
					return domain.ConversationTurn{}, false, domain.ErrClientMessageConflict
				}
			} else if !legacyMessageMatches(existing, msg) {
				return domain.ConversationTurn{}, false, domain.ErrClientMessageConflict
			}
		}
		turn, err := st.TurnByID(ctx, existing.TurnID)
		if err != nil {
			return domain.ConversationTurn{}, false, errors.Errorf("recover sent turn: %w", err)
		}
		return turn, true, nil
	}

	return domain.ConversationTurn{}, false, nil
}

func encodeSteerDeliveryRequest(msg ports.ChatUserMessage) (string, error) {
	encoded, err := json.Marshal(steerDeliveryRequest{
		Text: msg.Text, Content: msg.Content, Excerpts: msg.Excerpts, Origin: normalizeOrigin(msg.Origin),
		SenderSessionID: msg.SenderSessionID,
		Settings: deliveryRequestSettings{
			Model: msg.Settings.Model, Effort: msg.Settings.Effort, Approval: msg.Settings.Approval,
		},
	})
	if err != nil {
		return "", errors.Errorf("encode steer delivery request: %w", err)
	}
	if msg.UploadedFiles {
		// Reservation is not acceptance. Store only the replay identity so
		// the draft trigger doesn't commit files before provider dispatch.
		// The steer activity itself retains the message and its previews.
		return fmt.Sprintf(`{"uploadSHA256":"%x"}`, sha256.Sum256(encoded)), nil
	}
	return string(encoded), nil
}

func replaySteerDelivery(
	delivery domain.ConversationSteerDelivery,
	requestJSON string,
) (SteerResult, error) {
	if delivery.RequestJSON != requestJSON {
		return SteerResult{}, ErrSteerIdempotencyConflict
	}
	switch delivery.State {
	case domain.ConversationSteerAccepted:
		return SteerResult{
			ProviderTurnID: delivery.ProviderTurnID,
			ActivityID:     delivery.ActivityID,
			Replayed:       true,
		}, nil
	case domain.ConversationSteerRejected:
		return SteerResult{}, replaySteerRejection(delivery)
	case domain.ConversationSteerReserved:
		return SteerResult{}, ErrSteerDeliveryUncertain
	default:
		return SteerResult{}, errors.Errorf("%w: invalid durable state %q",
			ErrSteerDeliveryUncertain, delivery.State)
	}
}

func replaySteerRejection(delivery domain.ConversationSteerDelivery) error {
	var cause error
	switch delivery.RejectionKind {
	case domain.ConversationSteerRejectedNoActiveTurn:
		cause = ErrNoActiveTurn
	case domain.ConversationSteerRejectedUnsupported:
		cause = ErrSteerUnsupported
	case domain.ConversationSteerRejectedTurnNotSteerable:
		cause = ErrTurnNotSteerable
	case domain.ConversationSteerRejectedContentUnsupported:
		cause = ErrSteerContentUnsupported
	case domain.ConversationSteerRejectedByProvider:
		cause = ErrProviderRefused
	case domain.ConversationSteerRejectedInterfaceTransition:
		cause = ErrControllerHandoff
	default:
		return errors.Errorf("%w: invalid durable rejection %q",
			ErrSteerDeliveryUncertain, delivery.RejectionKind)
	}
	return storedSteerRejection{message: delivery.RejectionMessage, cause: cause}
}

func classifySteerRejection(
	err error,
) (domain.ConversationSteerRejectionKind, bool, error) {
	switch {
	case errors.Is(err, ports.ErrChatNoSteerableTurn):
		// The turn ended, or was replaced, between AO's check and the provider's.
		// The provider is the authority on that, and losing the race is ordinary.
		return domain.ConversationSteerRejectedNoActiveTurn, true, ErrNoActiveTurn
	case errors.Is(err, ports.ErrChatTurnNotSteerable):
		return domain.ConversationSteerRejectedTurnNotSteerable, true,
			errors.Errorf("%w: %w", ErrTurnNotSteerable, err)
	case errors.Is(err, ports.ErrChatSteerContentUnsupported):
		return domain.ConversationSteerRejectedContentUnsupported, true,
			errors.Errorf("%w: %w", ErrSteerContentUnsupported, err)
	}
	classified := classify(err)
	if errors.Is(classified, ErrProviderRefused) {
		return domain.ConversationSteerRejectedByProvider, true, classified
	}
	return "", false, classified
}

func makeSteerActivity(
	id string,
	msg ports.ChatUserMessage,
	sourceTurnID string,
	providerInputs ...steerProviderInput,
) (domain.ConversationActivity, error) {
	detail := map[string]any{
		"event":  "steer",
		"text":   msg.Text,
		"origin": string(normalizeOrigin(msg.Origin)),
	}
	if msg.AuthoredByUser {
		detail["authoredByUser"] = true
	}
	if msg.SenderSessionID != "" {
		detail["senderSessionId"] = msg.SenderSessionID
		if msg.SenderProjectID != "" {
			detail["senderProjectId"] = msg.SenderProjectID
		}
	}
	if msg.SenderDisplayName != "" {
		detail["senderDisplayName"] = msg.SenderDisplayName
	}
	if msg.SenderHost.HostID != "" {
		detail["senderHost"] = msg.SenderHost
	}
	if msg.ClientMessageID != "" {
		detail["clientMessageId"] = msg.ClientMessageID
	}
	if sourceTurnID != "" {
		detail["sourceTurnId"] = sourceTurnID
	}
	if len(providerInputs) > 0 {
		detail["providerInputCaptured"] = true
		detail["providerInputText"] = providerInputs[0].Text
		detail["providerInputContent"] = providerInputs[0].Content
		detail["providerInputSourceTurnIds"] = providerInputs[0].SourceTurnIDs
		detail["providerInputStoredOnTurn"] = providerInputs[0].StoredOnTurn
		if !providerInputs[0].SentAt.IsZero() {
			detail["sentAt"] = providerInputs[0].SentAt.UTC().Format(time.RFC3339Nano)
		}
		if providerInputs[0].Taken {
			detail["taken"] = true
		}
		if providerInputs[0].AnswerEdited {
			detail["answerEdited"] = true
		}
	}
	if len(msg.Content) > 0 {
		detail["content"] = msg.Content
	}
	encoded, err := json.Marshal(detail)
	if err != nil {
		return domain.ConversationActivity{}, errors.Errorf("encode steer detail: %w", err)
	}
	return domain.ConversationActivity{
		ID:     id,
		Kind:   domain.ActivityKindSystem,
		Status: domain.ActivityStatusCompleted,
		// Delivered, not pending: the provider accepted it before this ran.
		Summary: steerSummary(msg.Text),
		Detail:  encoded,
		// A synthetic item key, so a client retrying with the same idempotency
		// handle updates this row instead of adding a second one. Prefixed because
		// this id is AO's, not the provider's, and the two share a column.
		ProviderItemID: steerItemID(msg.ClientMessageID),
	}, nil
}

// steerItemID is the dedupe key for a recorded steer, or empty when the caller
// supplied no idempotency handle and every request is a distinct piece of guidance.
func steerItemID(clientMessageID string) string {
	if clientMessageID == "" {
		return ""
	}
	return "steer:" + clientMessageID
}

// steerSummary reduces guidance to a one-line label. The full text stays in the
// detail payload, so this only decides what a collapsed row reads like.
func steerSummary(text string) string {
	collapsed := strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(collapsed) <= maxSteerSummaryRunes {
		return collapsed
	}
	runes := []rune(collapsed)
	return strings.TrimRight(string(runes[:maxSteerSummaryRunes]), " ") + "…"
}

func queuedBatchIDs(batch []domain.QueuedTurn) []string {
	ids := make([]string, 0, len(batch))
	for _, queued := range batch {
		ids = append(ids, queued.TurnID)
	}
	return ids
}

// drainRun is how many queued messages, from the front, the next turn takes:
// everything waiting goes as one input, the user's typed messages included
// (the claim puts those first, see domain.TypedFirst). It stops before a message sent to
// another agent, which waits for its switch.
func drainRun(queue []domain.QueuedTurn) int {
	if len(queue) == 0 {
		return 0
	}
	n := 1
	for n < len(queue) && queue[n].ProviderSwitchJSON == "" {
		n++
	}
	return n
}

func typedByUser(q domain.QueuedTurn) bool {
	return domain.UserSentMessage(q.Origin, q.SenderSessionID, q.AuthoredByUser)
}

// resumesUser reports the user's earlier request, sent again after a newer message stopped it.
func resumesUser(q domain.QueuedTurn) bool {
	return !typedByUser(q) && strings.HasSuffix(q.Text, resumed)
}

// userRun is how many leading messages a turn takes: the user's own go without what waits behind them, and an earlier
// request of theirs goes alone, since the user sees that turn's reply.
func userRun(queue []domain.QueuedTurn) int {
	if len(queue) > 0 && resumesUser(queue[0]) {
		return 1
	}
	if i := slices.IndexFunc(queue, func(q domain.QueuedTurn) bool { return !typedByUser(q) }); i > 0 {
		return i
	}
	return len(queue)
}
