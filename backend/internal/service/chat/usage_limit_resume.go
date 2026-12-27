package chat

import (
	"context"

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
