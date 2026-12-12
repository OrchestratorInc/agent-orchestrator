package chat

import (
	"context"
	"sort"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// rollbackProvider asks the provider to discard turn and everything after it.
//
// A provider that names turns by AO's provider turn id gets that id. One that
// names them by the user message that opened them gets what AO sent from that
// message on: the provider turn id is a handle AO made up for one process, which
// such a provider never saw.
func (c *Controller) rollbackProvider(ctx context.Context, turn domain.ConversationTurn) error {
	if rollbacker, ok := c.conv.(ports.ChatRollbacker); ok {
		return rollbacker.Rollback(ctx, turn.ProviderTurnID)
	}
	rollbacker, ok := c.conv.(ports.ChatMessageRollbacker)
	if !ok {
		return ErrRollbackUnsupported
	}
	target, err := c.messageRollbackTarget(ctx, turn)
	if err != nil {
		return err
	}
	return rollbacker.RollbackToMessage(ctx, target)
}

// messageRollbackTarget names turn by the user messages the provider was sent
// from its opening message on.
//
// The messages are the active branch's, without rolled-back turns, so they are
// what the provider still holds. A message whose turn never reached the
// provider, such as a queued one, is left out. One whose turn failed is sent but
// marked maybe-undelivered: the provider may have lost the prompt or recorded
// it before failing, and only it can tell which. The first one on turn is its
// opening message: a steer delivered into a running turn is recorded on the
// same turn after it.
func (c *Controller) messageRollbackTarget(ctx context.Context, turn domain.ConversationTurn) (ports.ChatRollbackTarget, error) {
	target := ports.ChatRollbackTarget{ProviderTurnID: turn.ProviderTurnID}
	messages, err := c.store.ConversationMessages(ctx, turn.ConversationID)
	if err != nil {
		return target, errors.Errorf("load messages for rollback of %s: %w", turn.ID, err)
	}
	sort.SliceStable(messages, func(i, j int) bool { return messages[i].Sequence < messages[j].Sequence })

	delivered := map[string]bool{turn.ID: turn.ProviderTurnID != ""}
	// A failed turn keeps its provider turn id even when its prompt never
	// reached the provider, so its messages are only possibly delivered.
	failed := map[string]bool{turn.ID: turn.State == domain.TurnStateFailed}
	uncertain := false
	started := false
	for _, message := range messages {
		if message.Role != domain.MessageRoleUser || message.TurnID == "" {
			continue
		}
		if !started {
			if message.TurnID != turn.ID {
				continue
			}
			started = true
			target.ClientMessageID = message.ClientMessageID
		}
		reached, known := delivered[message.TurnID]
		if !known {
			owner, err := c.store.TurnByID(ctx, message.TurnID)
			if err != nil {
				return target, errors.Errorf("load turn %s for rollback of %s: %w", message.TurnID, turn.ID, err)
			}
			reached = owner.ProviderTurnID != ""
			delivered[message.TurnID] = reached
			failed[message.TurnID] = owner.State == domain.TurnStateFailed
		}
		if reached {
			target.UserMessages = append(target.UserMessages, message.Text)
			target.MaybeUndelivered = append(target.MaybeUndelivered, failed[message.TurnID])
			uncertain = uncertain || failed[message.TurnID]
		}
	}
	if !uncertain {
		target.MaybeUndelivered = nil
	}
	return target, nil
}
