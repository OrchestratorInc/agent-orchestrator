package chat

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var promptWakeRetryDelays = []time.Duration{time.Second, 5 * time.Second}

// RestartForNewPrompt ignores open views: the user changed the prompt and expects the session to follow it.
func (s *Service) RestartForNewPrompt(ctx context.Context, id domain.SessionID) (bool, error) {
	stopped, err := s.hibernateChat(ctx, id, hibernateOptions{promptRefresh: true, ignoreViews: true, minIdle: chatHibernateGrace})
	if !stopped && (err == nil || !s.stoppedForPrompt(id)) {
		return false, err
	}
	if err != nil {
		s.log.Warn("chat stop for a new prompt did not finish; its wake completes it", "session", id, "err", err)
	}
	s.startBackgroundWake(id)
	return true, nil
}

func (s *Service) noteStoppedForPrompt(id domain.SessionID) {
	s.wakeMu.Lock()
	defer s.wakeMu.Unlock()
	if s.promptStops == nil {
		s.promptStops = make(map[domain.SessionID]bool)
	}
	s.promptStops[id] = true
}

func (s *Service) stoppedForPrompt(id domain.SessionID) bool {
	s.wakeMu.Lock()
	defer s.wakeMu.Unlock()
	return s.promptStops[id]
}

// wakeStopped wakes id. The user did not ask for a prompt restart, so its failed start is retried before anyone sees it.
func (s *Service) wakeStopped(ctx context.Context, id domain.SessionID) error {
	if !s.stoppedForPrompt(id) {
		return s.wakeWithRetry(ctx, id)
	}
	for attempt := 1; ; attempt++ {
		timedOut, err := s.tryWake(ctx, id)
		if err == nil {
			return nil
		}
		if timedOut {
			err = errors.Errorf("%w: tried %d times, %s each: %w", ErrChatWakeTimedOut, attempt, chatWakeLimit, err)
		}
		if attempt > len(promptWakeRetryDelays) || !promptWakeRetryable(err) || !s.stoppedForPrompt(id) || s.stoppedForUpdate(id) {
			return err
		}
		s.log.Warn("chat did not start on its new prompt; trying again", "session", id, "attempt", attempt, "err", err)
		time.Sleep(promptWakeRetryDelays[attempt-1])
		if !s.stoppedForPrompt(id) {
			return err
		}
	}
}

func promptWakeRetryable(err error) bool {
	for _, final := range []error{context.Canceled, ports.ErrModelLoginChanged, ports.ErrChatAuthRequired, ports.ErrAgentAuthRequired, ports.ErrChatUsageLimited} {
		if errors.Is(err, final) {
			return false
		}
	}
	return true
}
