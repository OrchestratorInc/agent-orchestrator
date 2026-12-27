package chat

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ErrNoUsageLimitedTurn is a chat whose latest request did not stop at a usage limit.
var ErrNoUsageLimitedTurn = errors.New("no request of this chat waits at a usage limit. It may have been resumed already: check the chat before sending it again")

// ResumeSwitchPrompt goes with a usage-limited request resumed on another agent
// when its sender wrote nothing of their own. The handoff note marks each request the
// limit stopped; its "Unfinished request" is only the latest.
const ResumeSwitchPrompt = "The previous agent hit its usage limit before it could answer. Carry on with the unfinished request, and with any earlier request that stopped at the limit."

// UsageLimitedTurn is the chat's latest request, when it stopped at a usage limit.
func (s *Service) UsageLimitedTurn(ctx context.Context, id domain.SessionID) (domain.ConversationTurn, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return domain.ConversationTurn{}, err
	}
	turn, limited := s.limitedTurn(ctx, id)
	if !limited {
		return domain.ConversationTurn{}, ErrNoUsageLimitedTurn
	}
	return turn, nil
}

// ResumeUsageLimitedTurn runs that request again on the agent, account and model
// the session has now, ahead of the messages queued behind it, as Resume does.
func (s *Service) ResumeUsageLimitedTurn(ctx context.Context, id domain.SessionID) (domain.ConversationTurn, error) {
	turn, err := s.UsageLimitedTurn(ctx, id)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	return s.RetryTurn(ctx, id, turn.ID)
}

// ResumeWithPicks runs request's usage-limited turn again on the model, effort
// and permission mode it picks for the agent already running, or changes nothing.
// sameAgent is false, and nothing is done, when request names another agent.
// Any doubt that the picks run refuses it: they would cost the stopped request.
func (s *Service) ResumeWithPicks(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest, doubts []string) (result domain.ProviderSwitchResult, sameAgent bool, err error) {
	unlock, err := s.lockProviderSwitch(ctx, id)
	if err != nil {
		return result, false, err
	}
	defer unlock()
	record, err := s.requireChatSession(ctx, id)
	if err != nil || record.Harness != request.TargetHarness {
		return result, false, err
	}
	turn, err := s.UsageLimitedTurn(ctx, id)
	if err == nil && turn.ID != request.ResumeTurnID {
		err = ErrNoUsageLimitedTurn
	}
	if err != nil {
		return result, true, err
	}
	if len(doubts) > 0 {
		return result, true, &domain.ProviderSwitchError{
			Kind:   domain.ProviderSwitchRefusalUnsupported,
			Detail: strings.Join(doubts, "; ") + ". Nothing changed: to use it anyway, change it first, then resume on its own",
		}
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return result, true, err
	}
	previous, busy := controller.Settings(), controller.busy()
	release()
	if busy {
		return result, true, ErrTurnRunning
	}
	if result.SettingsUpdated, err = s.applyPicksToActiveTarget(ctx, id, request, &result); err != nil {
		return result, true, err
	}
	applied := s.now()
	resumed, err := s.RetryTurn(ctx, id, turn.ID)
	if err == nil && resumed.RequestedAt.Before(applied) {
		// Its automatic resume got there first, on the settings before these.
		err = ErrNoUsageLimitedTurn
	}
	if err != nil && result.SettingsUpdated {
		_, undo := s.SetTurnSettings(context.WithoutCancel(ctx), id, previous)
		err = errors.Join(err, undo)
	}
	return result, true, err
}
