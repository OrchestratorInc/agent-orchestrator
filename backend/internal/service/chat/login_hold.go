package chat

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// SignedInEvent marks the activity reading that releases a chat paused on a
// sign-in demand once a later account check answered it.
const SignedInEvent = "chat.account.signed-in"

// ReleaseLoginHold returns a chat that paused on a sign-in demand to idle once a
// later reading of its account found the login working. Clearing the demand is a
// conversation fact, so on its own it left the session holding the waiting_input
// the refusal set, and an idle chat kept reading needs_input until its next turn.
//
// In Chat, a waiting_input with no pending interaction is that sign-in pause:
// approvals and input requests each record one. Blocked is a pending decision
// and is never released here. A demand recorded since the check stays, and so
// does a session whose controller generation is gone, which nothing can fence.
func (s *Service) ReleaseLoginHold(ctx context.Context, id domain.SessionID) error {
	if s.sessions == nil || s.activity == nil {
		return nil
	}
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
	if err != nil || account == nil || account.ReauthRequiredAt != nil {
		return err
	}
	return s.activity.ApplyActivitySignal(ctx, id, ports.ActivitySignal{
		Valid:                true,
		State:                domain.ActivityIdle,
		Timestamp:            s.now(),
		Event:                SignedInEvent,
		ControllerGeneration: rec.Metadata.ControllerGeneration,
	})
}
