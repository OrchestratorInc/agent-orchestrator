package chat

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// SignedInEvent names the activity signal that returns a chat to idle once its
// account's sign-in demand has been cleared.
const SignedInEvent = "chat.account.signed-in"

// ReleaseLoginHold returns a chat that was paused on a sign-in demand to idle
// once that demand is cleared, as long as nothing else is still waiting on the
// user and no newer demand has arrived.
func (s *Service) ReleaseLoginHold(ctx context.Context, id domain.SessionID, confirmedAt time.Time) error {
	if s.sessions == nil || s.activity == nil {
		return nil
	}
	controller, _ := s.Controller(id)
	if controller == nil {
		return nil
	}
	controller.sendMu.Lock()
	defer controller.sendMu.Unlock()
	controller.loginHoldMu.Lock()
	defer controller.loginHoldMu.Unlock()
	if controller.busy() {
		return nil
	}
	for range 3 {
		rec, ok, err := s.sessions.GetSession(ctx, id)
		if err != nil || !ok {
			return err
		}
		if rec.IsTerminated || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
			return nil
		}
		if rec.Activity.State != domain.ActivityWaitingInput || rec.Metadata.ControllerGeneration == "" {
			return nil
		}
		if rec.Metadata.ControllerGeneration != controller.generation {
			return nil
		}
		conversation, err := s.store.ConversationForSession(ctx, id)
		if errors.Is(err, domain.ErrNoConversation) {
			return nil
		}
		if err != nil {
			return err
		}
		pending, err := s.store.HasPendingConversationInteractions(ctx, conversation.ID)
		if err != nil || pending {
			return err
		}
		account, err := s.store.ConversationAccount(ctx, conversation.ID)
		if err != nil || account == nil {
			return err
		}
		// The demand is cleared before this release runs, so a missing demand is
		// expected; only a newer demand, recorded at or after confirmedAt, still holds.
		if account.ReauthRequiredAt != nil && !account.ReauthRequiredAt.Before(confirmedAt) {
			return nil
		}
		if err := s.activity.ApplyActivitySignal(ctx, id, ports.ActivitySignal{
			Valid:                 true,
			SuppressMergeTeardown: true,
			State:                 domain.ActivityIdle,
			Timestamp:             s.now(),
			Event:                 SignedInEvent,
			ControllerGeneration:  rec.Metadata.ControllerGeneration,
			ExpectedRevision:      &rec.Revision,
		}); err != nil {
			if errors.Is(err, ports.ErrActivityProjectionContention) {
				continue
			}
			return err
		}
		current, found, err := s.sessions.GetSession(ctx, id)
		if err != nil {
			return err
		}
		if !found || current.Revision == rec.Revision || current.Activity.State != domain.ActivityWaitingInput {
			return nil
		}
	}
	return errors.New("session activity changed while releasing sign-in hold")
}
