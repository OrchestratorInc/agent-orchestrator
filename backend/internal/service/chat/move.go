package chat

import (
	"context"
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// movedQuestionNote replaces a question a move closed, so it is not silently lost.
const movedQuestionNote = "Your last turn was stopped to move this session while it waited for the user's answer to a question or an approval. That request is closed. Ask again if you still need the answer."

// ChatMidTurn reports work a move to another computer would cut off: a turn, a
// question or approval waiting for the user, or a queued message about to run.
// A queue held by a failed turn or a usage limit runs nothing, so it is carried.
func (s *Service) ChatMidTurn(ctx context.Context, id domain.SessionID) (bool, error) {
	controller, err := s.Controller(id)
	if errors.Is(err, ErrNoController) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	// A send the provider has not acknowledged holds the lock, and is work too.
	if !lockWithin(ctx, &controller.sendMu, forcedHandoffInterruptLimit) {
		return true, ctx.Err()
	}
	defer controller.sendMu.Unlock()
	return controller.midTurn(ctx)
}

func (c *Controller) midTurn(ctx context.Context) (bool, error) {
	if c.State() == ports.ChatControllerStopped {
		return false, nil
	}
	c.mu.Lock()
	busy := c.pendingTurnID != "" || c.dispatchingTurnID != "" || c.compactionPending
	c.mu.Unlock()
	if busy {
		return true, nil
	}
	if running, err := c.store.ListVisibleRunningTurnProviderIDs(ctx, c.conversation.ID); err != nil || len(running) > 0 {
		return true, err
	}
	if pending, err := c.store.HasPendingConversationInteractions(ctx, c.conversation.ID); err != nil || pending {
		return true, err
	}
	if _, err := c.store.NextQueuedTurn(ctx, c.conversation.ID); errors.Is(err, domain.ErrNoQueuedTurn) {
		return false, nil
	} else if err != nil {
		return true, err
	}
	if c.waitingForResume(ctx) {
		return false, nil
	}
	held, err := c.queueHeld(ctx)
	return !held, err
}

// HoldChatForMove closes a chat to new work before a move stops its agent, and
// hands its queued messages to keep, which must store them before they leave the
// queue. Unless stopTurn is set it refuses a chat mid-turn with ErrTurnRunning.
// AbortChatHandoff reopens the chat.
func (s *Service) HoldChatForMove(ctx context.Context, id domain.SessionID, stopTurn bool, keep func([]domain.SessionTransferMessage) error) error {
	controller, err := s.Controller(id)
	if errors.Is(err, ErrNoController) {
		conversation, err := s.store.ConversationForSession(ctx, id)
		if errors.Is(err, domain.ErrNoConversation) {
			return nil
		}
		if err != nil {
			return err
		}
		first, err := closedQuestionNote(ctx, s.store, conversation.ID)
		if err != nil {
			return err
		}
		return keepQueueForMove(ctx, s.store, conversation.ID, first, keep, s.now())
	}
	if err != nil {
		return err
	}
	return controller.holdForMove(ctx, stopTurn, keep)
}

func (c *Controller) holdForMove(ctx context.Context, stopTurn bool, keep func([]domain.SessionTransferMessage) error) (err error) {
	if withdrawer, ok := c.conv.(ports.ChatSteerWithdrawer); ok && stopTurn {
		restore := withdrawer.WithdrawPendingSteers()
		defer func() {
			if err != nil && restore != nil {
				restore()
			}
		}()
	}
	if !lockWithin(ctx, &c.sendMu, forcedHandoffInterruptLimit) {
		if !stopTurn {
			return errors.Join(ErrTurnRunning, ctx.Err())
		}
		return c.holdStuckChatForMove(ctx, keep)
	}
	defer c.sendMu.Unlock()
	c.mu.Lock()
	handoff := c.handoff
	c.mu.Unlock()
	if handoff != controllerHandoffNone && handoff != controllerHandoffHibernate {
		return ErrControllerHandoff
	}
	if !stopTurn {
		if busy, err := c.midTurn(ctx); err != nil {
			return err
		} else if busy {
			return ErrTurnRunning
		}
	}
	first, err := closedQuestionNote(ctx, c.store, c.conversation.ID)
	if err != nil {
		return err
	}
	if stopTurn {
		if err := c.returnUnreadMessages(ctx); err != nil {
			return err
		}
	}
	if err := keepQueueForMove(ctx, c.store, c.conversation.ID, first, keep, c.now()); err != nil {
		return err
	}
	if stopTurn {
		c.interruptRunningTurns(ctx)
	}
	c.mu.Lock()
	if c.handoff == controllerHandoffNone {
		c.handoff = controllerHandoffInterfaceInterrupt
	}
	c.mu.Unlock()
	return nil
}

// holdStuckChatForMove stops a provider that never acknowledged a send, which
// frees the lock, and takes the queue before the stop would fail it.
func (c *Controller) holdStuckChatForMove(ctx context.Context, keep func([]domain.SessionTransferMessage) error) error {
	first, err := closedQuestionNote(ctx, c.store, c.conversation.ID)
	if err != nil {
		return err
	}
	c.mu.Lock()
	if c.handoff != controllerHandoffNone {
		c.mu.Unlock()
		return ErrControllerHandoff
	}
	c.handoff = controllerHandoffInterfaceInterrupt
	c.keepQueuedThroughHandoff = true
	c.mu.Unlock()
	stopCtx, cancel := context.WithTimeout(ctx, forcedHandoffInterruptLimit)
	stopErr := c.Terminate(stopCtx)
	cancel()
	if !lockWithin(ctx, &c.sendMu, forcedHandoffInterruptLimit) {
		return errors.Join(errors.New("the provider did not release its pending send after it was stopped"), stopErr)
	}
	defer c.sendMu.Unlock()
	if err := c.returnUnreadMessages(ctx); err != nil {
		return err
	}
	c.interruptRunningTurns(ctx)
	if err := keepQueueForMove(ctx, c.store, c.conversation.ID, first, keep, c.now()); err != nil {
		return err
	}
	c.mu.Lock()
	c.keepQueuedThroughHandoff = false
	c.mu.Unlock()
	if err := c.cleanupOwnedControllerWork(ctx, c.now()); err != nil {
		c.log.Error("failed to clean up the chat a move stopped", "session", c.sessionID, "error", err)
	}
	return nil
}

// returnUnreadMessages queues again what the agent has not read, so the move takes it along.
func (c *Controller) returnUnreadMessages(ctx context.Context) error {
	running, err := c.store.ListVisibleRunningTurnProviderIDs(ctx, c.conversation.ID)
	for _, providerTurnID := range running {
		turn, found, turnErr := c.store.TurnStart(ctx, c.conversation.ID, providerTurnID)
		if turnErr == nil && found {
			turnErr = errors.Join(c.store.HoldUntakenSteers(ctx, c.conversation.ID, turn.TurnID, c.now()),
				c.store.ReturnHeldSteers(ctx, c.conversation.ID, turn.TurnID, c.now()))
		}
		err = errors.Join(err, turnErr)
	}
	return err
}

// interruptRunningTurns records the stop the user asked for, before the agent's exit reads as a failure.
func (c *Controller) interruptRunningTurns(ctx context.Context) {
	running, err := c.store.ListVisibleRunningTurnProviderIDs(ctx, c.conversation.ID)
	for _, providerTurnID := range running {
		err = errors.Join(err, c.store.SettleTurn(ctx, c.conversation.ID, providerTurnID, domain.TurnStateInterrupted, "", c.now()))
	}
	if err != nil {
		c.log.Error("failed to record the turns a move stopped", "session", c.sessionID, "error", err)
	}
}

func closedQuestionNote(ctx context.Context, store Store, conversationID string) ([]domain.SessionTransferMessage, error) {
	pending, err := store.HasPendingConversationInteractions(ctx, conversationID)
	if err != nil || !pending {
		return nil, err
	}
	return []domain.SessionTransferMessage{{Text: movedQuestionNote}}, nil
}

// HasChatMessage reports whether the chat already took a message under this client ID.
func (s *Service) HasChatMessage(ctx context.Context, id domain.SessionID, clientMessageID string) (bool, error) {
	conversation, err := s.store.ConversationForSession(ctx, id)
	if errors.Is(err, domain.ErrNoConversation) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_, found, err := s.store.ConversationMessageByClientID(ctx, conversation.ID, clientMessageID)
	return found, err
}

// NoteUnsentForMove records in the chat a queued message a move did not send.
// Repeating it with the same key changes nothing.
func (s *Service) NoteUnsentForMove(ctx context.Context, id domain.SessionID, key string, message domain.SessionTransferMessage) error {
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return err
	}
	return s.store.UpsertActivity(ctx, conversation.ID, "", domain.ConversationActivity{
		ID:             s.newID(),
		Kind:           domain.ActivityKindError,
		Status:         domain.ActivityStatusFailed,
		Summary:        message.UnsentNote(),
		ProviderItemID: "move-unsent:" + key,
	}, s.now())
}

func keepQueueForMove(ctx context.Context, store Store, conversationID string, messages []domain.SessionTransferMessage, keep func([]domain.SessionTransferMessage) error, now time.Time) error {
	queued, err := store.ListQueuedBatch(ctx, conversationID, 0)
	if err != nil && !errors.Is(err, domain.ErrNoQueuedTurn) {
		return err
	}
	for _, turn := range queued {
		message := domain.SessionTransferMessage{
			Text:           turn.Text,
			AuthoredByUser: turn.Origin == domain.MessageOriginHuman || turn.AuthoredByUser,
			SenderName:     turn.SenderDisplayName,
		}
		if turn.ProviderSwitchJSON != "" {
			var waiting queuedProviderSwitch
			if err := json.Unmarshal([]byte(turn.ProviderSwitchJSON), &waiting); err != nil {
				return errors.Errorf("read the agent a queued message is for: %w", err)
			}
			message.ForAgent = waiting.TargetHarness
		}
		if hasAttachments(turn.DeliveryContentJSON) {
			message.Text += "\n\n(The files attached to this message stayed on the computer it was sent from.)"
		}
		messages = append(messages, message)
	}
	if len(messages) == 0 {
		return nil
	}
	if err := keep(messages); err != nil {
		return err
	}
	if len(queued) > 0 {
		if _, err := store.CancelAllQueuedTurns(ctx, conversationID, now); err != nil {
			return err
		}
	}
	// An error here would drop the saved queue; a question left open can still be answered.
	_ = store.FailPendingInputs(ctx, conversationID, "", now)
	return nil
}
