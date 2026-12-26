package chat

import (
	"context"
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
	controller.sendMu.Lock()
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
		return keepQueueForMove(ctx, s.store, conversation.ID, nil, keep, s.now())
	}
	if err != nil {
		return err
	}
	return controller.holdForMove(ctx, stopTurn, keep)
}

func (c *Controller) holdForMove(ctx context.Context, stopTurn bool, keep func([]domain.SessionTransferMessage) error) error {
	c.sendMu.Lock()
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
	var first []domain.SessionTransferMessage
	if pending, err := c.store.HasPendingConversationInteractions(ctx, c.conversation.ID); err != nil {
		return err
	} else if pending && c.State() != ports.ChatControllerStopped {
		first = append(first, domain.SessionTransferMessage{Text: movedQuestionNote})
	}
	if err := keepQueueForMove(ctx, c.store, c.conversation.ID, first, keep, c.now()); err != nil {
		return err
	}
	c.mu.Lock()
	if c.handoff == controllerHandoffNone {
		c.handoff = controllerHandoffInterfaceInterrupt
	}
	c.mu.Unlock()
	return nil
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
	if len(queued) == 0 {
		return nil
	}
	_, err = store.CancelAllQueuedTurns(ctx, conversationID, now)
	return err
}
