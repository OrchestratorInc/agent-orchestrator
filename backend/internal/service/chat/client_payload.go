package chat

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
)

// DeliveredTurnID returns the turn of the message a session was already sent
// under clientMessageID, whatever its text. A turn that failed or was withdrawn
// may never have reached the provider, so it is not one.
func (s *Service) DeliveredTurnID(ctx context.Context, id domain.SessionID, clientMessageID string) (string, bool, error) {
	if clientMessageID == "" {
		return "", false, nil
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return "", false, err
	}
	turn, found, err := chatflow.SentMessageReceipt(ctx, s.store, conversation.ID, ports.ChatUserMessage{ClientMessageID: clientMessageID}, true)
	if err != nil || !found || turn.State == domain.TurnStateFailed || turn.State == domain.TurnStateCancelled {
		return "", false, err
	}
	return turn.ID, true, nil
}

func (s *Service) sentMessageRetry(ctx context.Context, id domain.SessionID, msg ports.ChatUserMessage) (domain.ConversationTurn, bool, error) {
	if msg.ClientMessageID == "" {
		return domain.ConversationTurn{}, false, nil
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return domain.ConversationTurn{}, false, errors.Errorf("recover sent conversation: %w", err)
	}
	return chatflow.SentMessageReceipt(ctx, s.store, conversation.ID, msg, false)
}
