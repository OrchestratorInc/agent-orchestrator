package chat

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// rollbackProvider asks the provider to discard turn and everything after it.
//
// A provider that names turns by AO's provider turn id gets that id. One that
// names them by the user message that opened them gets the client message id AO
// sent with that message as well: the provider turn id is a handle AO made up
// for one process, which such a provider never saw.
func (c *Controller) rollbackProvider(ctx context.Context, turn domain.ConversationTurn) error {
	if rollbacker, ok := c.conv.(ports.ChatRollbacker); ok {
		return rollbacker.Rollback(ctx, turn.ProviderTurnID)
	}
	rollbacker, ok := c.conv.(ports.ChatMessageRollbacker)
	if !ok {
		return ErrRollbackUnsupported
	}
	clientMessageID, err := c.turnClientMessageID(ctx, turn)
	if err != nil {
		return err
	}
	return rollbacker.RollbackToMessage(ctx, ports.ChatRollbackTarget{
		ProviderTurnID:  turn.ProviderTurnID,
		ClientMessageID: clientMessageID,
	})
}

// turnClientMessageID is the client message id of the user message that opened
// turn, or "" when it has none. The first one is the turn's opening message: a
// steer delivered into a running turn is recorded on the same turn after it.
func (c *Controller) turnClientMessageID(ctx context.Context, turn domain.ConversationTurn) (string, error) {
	messages, err := c.store.ConversationMessages(ctx, turn.ConversationID)
	if err != nil {
		return "", errors.Errorf("load messages for rollback of %s: %w", turn.ID, err)
	}
	for _, message := range messages {
		if message.TurnID == turn.ID && message.Role == domain.MessageRoleUser && message.ClientMessageID != "" {
			return message.ClientMessageID, nil
		}
	}
	return "", nil
}
