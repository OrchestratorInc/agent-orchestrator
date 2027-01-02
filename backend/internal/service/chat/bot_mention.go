package chat

import (
	"context"
	"encoding/json"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// BotReplyEvent is the system activity discriminator of a mentioned orchestrator's answer.
const BotReplyEvent = "bot_reply"

// RelaySharedChatTurn delivers a message the user shared with another orchestrator, naming the chat it came from.
func (s *Service) RelaySharedChatTurn(ctx context.Context, id domain.SessionID, text, clientMessageID, senderName string) error {
	_, err := s.relayChatTurn(ctx, id, text, clientMessageID, ports.MessageDeliveryOptions{AuthoredByUser: true, SenderName: senderName})
	return err
}

// RecordBotReply shows a mentioned orchestrator's answer in the chat that mentioned it, on the turn of the
// message that mentioned it, without starting a turn.
func (s *Service) RecordBotReply(ctx context.Context, id domain.SessionID, turnID, key string, reply domain.BotReply) error {
	conversationID, providerTurnID, err := s.noticePlace(ctx, id, turnID)
	if err != nil {
		return err
	}
	queuedTurnID := ""
	if reader, ok := s.store.(orchestratorMessageTurnReader); ok && turnID != "" {
		// A queued turn has no provider id yet, so noticePlace would pick the turn running before it.
		if turn, err := reader.TurnByID(ctx, turnID); err == nil && turn.ConversationID == conversationID && turn.ProviderTurnID == "" {
			providerTurnID, queuedTurnID = "", turn.ID
		}
	}
	detail, err := json.Marshal(struct {
		Event    string          `json:"event"`
		BotReply domain.BotReply `json:"botReply"`
	}{BotReplyEvent, reply})
	if err != nil {
		return errors.Errorf("encode bot reply: %w", err)
	}
	return s.store.UpsertActivity(ctx, conversationID, providerTurnID, domain.ConversationActivity{
		ID:             s.newID(),
		TurnID:         queuedTurnID,
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusCompleted,
		Summary:        reply.Text,
		Detail:         detail,
		ProviderItemID: "bot-reply:" + key,
	}, s.now())
}
