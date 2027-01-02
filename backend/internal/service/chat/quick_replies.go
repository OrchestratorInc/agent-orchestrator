package chat

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/quickreply"
)

// ErrQuickRepliesOrchestratorOnly refuses quick replies from anyone but the orchestrator whose chat they go to.
var ErrQuickRepliesOrchestratorOnly = errors.New("only an orchestrator can offer quick replies, and only in its own chat")

// SuggestReplies records the replies an orchestrator offers with the message of the turn it is running, and returns
// at once: nothing waits for the user, and nothing notifies them.
func (s *Service) SuggestReplies(ctx context.Context, id domain.SessionID, replies []quickreply.Reply) error {
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return err
	}
	if from := caller.From(ctx); record.Kind != domain.KindOrchestrator || (from != "" && from != string(id)) {
		return ErrQuickRepliesOrchestratorOnly
	}
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	return controller.recordQuickReplies(ctx, replies)
}

func (c *Controller) recordQuickReplies(ctx context.Context, replies []quickreply.Reply) error {
	replies, err := quickreply.Validate(replies)
	if err != nil {
		return err
	}
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	providerTurnID, ok := c.awaitAcknowledgedTurn(ctx)
	if !ok {
		return ErrNoActiveTurn
	}
	found, err := c.store.SetTurnQuickReplies(ctx, c.conversation.ID, providerTurnID, replies)
	if err != nil {
		return err
	}
	if !found {
		return ErrNoActiveTurn
	}
	return nil
}
