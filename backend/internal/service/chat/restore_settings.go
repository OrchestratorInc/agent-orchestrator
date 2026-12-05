package chat

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// SaveConversationModel makes model and effort the chat's own saved settings.
// A resumed controller takes its model and effort from those, not from its
// caller, so a restore on a new model saves it here before the relaunch. A
// session with no conversation yet has nothing to save; its first start
// records the caller's choice.
func (s *Service) SaveConversationModel(ctx context.Context, id domain.SessionID, model, effort string) error {
	conversation, err := s.store.ConversationForSession(ctx, id)
	if errors.Is(err, domain.ErrNoConversation) {
		return nil
	}
	if err != nil {
		return err
	}
	settings := conversation.Settings
	settings.Model, settings.ReasoningEffort = model, effort
	return s.store.SetConversationSettings(ctx, conversation.ID, settings, s.now())
}
