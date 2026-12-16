package chat

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// RestartForNewPrompt ignores open views: the user changed the prompt and expects the session to follow it.
func (s *Service) RestartForNewPrompt(ctx context.Context, id domain.SessionID) (bool, error) {
	stopped, err := s.hibernateChat(ctx, id, hibernateOptions{promptRefresh: true, ignoreViews: true, minIdle: chatHibernateGrace})
	if err != nil || !stopped {
		return false, err
	}
	s.startBackgroundWake(id)
	return true, nil
}
