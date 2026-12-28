package chat

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const ciSteerPreamble = "[Automated CI update delivered mid-turn. Do not abandon your current task or override explicit user constraints on unrelated files. Address this CI failure during this turn. If the CI fix is independent of your in-progress edits, commit and push the CI fix as its own clean commit when possible; otherwise verify and push once your edits are consistent.]\n\n"

func isQueuedCINudge(row domain.QueuedTurn) bool {
	if row.ClientMessageID == "" || row.AuthoredByUser || normalizeOrigin(row.Origin) == domain.MessageOriginHuman {
		return false
	}
	if row.ProviderSwitchJSON != "" {
		return false
	}
	key, ok := domain.PRNudgeKeyFromClientID(row.ClientMessageID)
	return ok && strings.HasPrefix(key, "ci:")
}

func allQueuedCINudges(batch []domain.QueuedTurn) bool {
	if len(batch) == 0 {
		return false
	}
	for _, row := range batch {
		if !isQueuedCINudge(row) {
			return false
		}
	}
	return true
}

// CanSteerCI reports whether a CI failure can join the session's running Chat turn.
func (s *Service) CanSteerCI(ctx context.Context, id domain.SessionID) bool {
	c, err := s.Controller(id)
	if err != nil || s.HasComposerDraft(id) || c.harness == domain.HarnessAgy || c.handoffActive() || !c.busy() {
		return false
	}
	if _, ok := c.steerer(); !ok {
		return false
	}
	if held, err := c.queueHeld(ctx); err != nil || held || c.userWaits(ctx) {
		return false
	}
	c.mu.Lock()
	asking := len(c.askQuestions) > 0
	c.mu.Unlock()
	if pending, err := c.store.HasPendingConversationInteractions(ctx, c.conversation.ID); asking || err != nil || pending {
		return false
	}
	batch, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	return errors.Is(err, domain.ErrNoQueuedTurn) || err == nil && (len(batch) == 0 || allQueuedCINudges(batch))
}

// SteerQueuedCI steers queued CI failure nudges into an active Chat turn when supported, returning false to fall back to queued delivery.
func (s *Service) SteerQueuedCI(ctx context.Context, id domain.SessionID, before func([]string) bool) (bool, error) {
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return false, err
	}
	if record.HibernatedAt != nil || record.Activity.State.NeedsInput() {
		return false, nil
	}
	controller, err := s.Controller(id)
	if errors.Is(err, ErrNoController) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return controller.SteerQueuedCI(ctx, before)
}

// SteerQueuedCI claims a pure-CI queued batch and steers it into the running turn, releasing it back to the queue on refusal.
func (c *Controller) SteerQueuedCI(ctx context.Context, before func([]string) bool) (bool, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()

	if c.handoffActive() || !c.busy() {
		return false, nil
	}
	// agy acp uses overlapping session/prompt steering, which can silently drop mid-turn CI nudges.
	if c.harness == domain.HarnessAgy {
		return false, nil
	}
	steerer, ok := c.steerer()
	if !ok {
		return false, nil
	}
	held, err := c.queueHeld(ctx)
	if err != nil {
		return false, err
	}
	if held || c.userWaits(ctx) {
		return false, nil
	}
	c.mu.Lock()
	hasAskQuestions := len(c.askQuestions) > 0
	c.mu.Unlock()
	if hasAskQuestions {
		return false, nil
	}
	pendingInteractions, err := c.store.HasPendingConversationInteractions(ctx, c.conversation.ID)
	if err != nil {
		return false, err
	}
	if pendingInteractions {
		return false, nil
	}
	target, ok := c.awaitAcknowledgedTurn(ctx)
	if !ok {
		return false, nil
	}

	c.dropStaleQueuedAutomation(ctx)

	preview, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !allQueuedCINudges(preview) {
		return false, nil
	}

	batch, err := c.store.ClaimQueuedBatch(ctx, c.conversation.ID, false, 0, c.now())
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if len(batch) == 0 {
		return false, nil
	}
	turnIDs := queuedBatchIDs(batch)
	if !allQueuedCINudges(batch) || (before != nil && !before(queuedClientIDs(batch))) {
		if releaseErr := c.releaseQueuedBatchWithRetry(turnIDs); releaseErr != nil {
			return false, releaseErr
		}
		return false, nil
	}

	providerMessage, err := c.queuedBatchInput(ctx, batch, nil)
	if err != nil {
		if releaseErr := c.releaseQueuedBatchWithRetry(turnIDs); releaseErr != nil {
			return false, errors.Join(err, releaseErr)
		}
		return false, err
	}
	providerMessage.Text = ciSteerPreamble + providerMessage.Text

	sentAt := c.now()
	ref, err := steerer.Steer(ctx, target, providerMessage)
	if err != nil {
		_, definitive, _ := classifySteerRejection(err)
		if definitive {
			if releaseErr := c.releaseQueuedBatchWithRetry(turnIDs); releaseErr != nil {
				return false, errors.Errorf("%w: release refused CI steer batch: %w", ErrSteerDeliveryUncertain, releaseErr)
			}
			return false, nil //nolint:nilerr // definitive provider refusal falls back to queued delivery
		}
		wrapped := classify(errors.Errorf("steer queued CI turn %s: %w", target, err))
		if failErr := c.store.FailQueuedBatch(context.WithoutCancel(ctx), c.conversation.ID,
			turnIDs, ErrSteerDeliveryUncertain.Error(), c.now(), false); failErr != nil {
			c.log.Error("failed to settle uncertain steered CI batch", "error", failErr)
		}
		// Keep post-turn verification armed instead of resending mid-turn or falling back to an empty queue.
		c.recordSteeredCITurn(target, queuedClientIDs(batch))
		return true, errors.Errorf("%w: %w", ErrSteerDeliveryUncertain, wrapped)
	}

	landed := ref.ProviderTurnID
	if landed == "" {
		landed = target
	}
	settleCtx := context.WithoutCancel(ctx)
	if err := c.store.MarkQueuedBatchStarted(settleCtx, c.conversation.ID, turnIDs, c.now()); err != nil {
		c.log.Error("failed to record steered CI batch acceptance", "error", err)
	}
	clientIDs := queuedClientIDs(batch)
	c.reportDispatched(clientIDs...)
	c.recordSteeredCITurn(landed, clientIDs)

	providerInput := steerProviderInput{
		Text:          providerMessage.Text,
		Content:       providerMessage.Content,
		SourceTurnIDs: turnIDs,
		SentAt:        sentAt,
		Taken:         ref.Taken,
	}
	targetTurn, err := c.store.TurnByProviderID(settleCtx, c.conversation.ID, landed)
	if err == nil && targetTurn.ProviderInputText == "" {
		err = c.store.RecordProviderInput(settleCtx, targetTurn.ID, providerMessage.Text)
		providerInput.StoredOnTurn = err == nil
	}
	if err != nil {
		if failErr := c.store.FailQueuedBatch(settleCtx, c.conversation.ID,
			turnIDs, ErrSteerDeliveryUncertain.Error(), c.now(), true); failErr != nil {
			c.log.Error("failed to settle steered CI batch with unrecorded provider input", "error", failErr)
		}
		c.log.Error("failed to record steered CI batch provider input", "error", err)
		return true, nil //nolint:nilerr // the agent already took the message
	}

	texts := make([]string, 0, len(batch))
	for _, q := range batch {
		texts = append(texts, q.Text)
	}
	displayMsg := ports.ChatUserMessage{
		Text:            strings.Join(texts, "\n\n---\n\n"),
		Origin:          domain.MessageOriginAutomation,
		ClientMessageID: batch[0].ClientMessageID,
	}
	activityID, recordErr := c.recordSteer(settleCtx, landed, displayMsg, providerInput)
	if recordErr != nil {
		_ = c.store.FailQueuedBatch(settleCtx, c.conversation.ID,
			turnIDs, ErrSteerDeliveryUncertain.Error(), c.now(), true)
		c.log.Error("failed to record steered CI batch", "error", recordErr)
		return true, nil //nolint:nilerr // the agent already took the message
	}
	if err := c.store.CompleteQueuedBatch(settleCtx, c.conversation.ID, turnIDs, landed, activityID, c.now()); err != nil {
		_ = c.store.FailQueuedBatch(settleCtx, c.conversation.ID,
			turnIDs, ErrSteerDeliveryUncertain.Error(), c.now(), true)
		c.log.Error("failed to complete steered CI batch", "error", err)
		return true, nil //nolint:nilerr // the agent already took the message
	}
	return true, nil
}

func (c *Controller) releaseQueuedBatchWithRetry(turnIDs []string) error {
	releaseCtx := context.WithoutCancel(c.bgCtx)
	var lastErr error
	for _, delay := range []time.Duration{0, 50 * time.Millisecond, 150 * time.Millisecond} {
		if delay > 0 {
			time.Sleep(delay)
		}
		err := c.store.ReleaseQueuedBatch(releaseCtx, c.conversation.ID, turnIDs)
		if err == nil {
			return nil
		}
		lastErr = err
	}
	c.mu.Lock()
	closed := c.bgClosed
	c.mu.Unlock()
	if !closed {
		ids := append([]string(nil), turnIDs...)
		c.bgWG.Go(func() {
			c.log.Error("failed to release refused CI steer batch; retrying until it succeeds", "session", c.sessionID, "turns", ids, "error", lastErr)
			delay := time.Second
			for {
				select {
				case <-c.bgCtx.Done():
					return
				case <-time.After(delay):
				}
				if err := c.store.ReleaseQueuedBatch(releaseCtx, c.conversation.ID, ids); err == nil {
					c.triggerDrain()
					return
				}
				delay = min(2*delay, 30*time.Second)
			}
		})
	}
	return lastErr
}

func (c *Controller) recordSteeredCITurn(providerTurnID string, clientIDs []string) {
	if providerTurnID == "" || len(clientIDs) == 0 {
		return
	}
	c.mu.Lock()
	ended := c.steeredCIEnded
	if !ended {
		if c.steeredCITurns == nil {
			c.steeredCITurns = map[string][]string{}
		}
		c.steeredCITurns[providerTurnID] = append(c.steeredCITurns[providerTurnID], clientIDs...)
	}
	c.mu.Unlock()
	if ended {
		c.dropSteeredCI(clientIDs)
	}
}

// rearmSteeredCI gives up on turns that will never report their end, so their CI messages can be sent again. A steer that
// returns later re-arms its own.
func (c *Controller) rearmSteeredCI() {
	c.mu.Lock()
	turns := c.steeredCITurns
	c.steeredCITurns = nil
	c.steeredCIEnded = true
	c.mu.Unlock()
	for _, clientIDs := range turns {
		c.dropSteeredCI(clientIDs)
	}
}

func (c *Controller) dropSteeredCI(clientIDs []string) {
	_, dropped := c.queuedDeliveryCheck.get()
	if dropped == nil {
		return
	}
	ctx := context.WithoutCancel(c.bgCtx)
	for _, clientID := range clientIDs {
		var err error
		for _, delay := range []time.Duration{0, 50 * time.Millisecond, 150 * time.Millisecond, 500 * time.Millisecond} {
			time.Sleep(delay)
			if err = dropped(ctx, c.sessionID, clientID); err == nil {
				break
			}
		}
		if err != nil {
			c.log.Error("chat: re-arm steered CI", "session", c.sessionID, "clientMessageId", clientID, "error", err)
		}
	}
}

func (c *Controller) takeSteeredCITurn(providerTurnID string) []string {
	if providerTurnID == "" {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	ids := c.steeredCITurns[providerTurnID]
	delete(c.steeredCITurns, providerTurnID)
	return ids
}
