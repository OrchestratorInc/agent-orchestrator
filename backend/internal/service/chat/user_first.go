package chat

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatflow"
)

const undeliveredReason = chatflow.UndeliveredReason

// errStopNotWanted reports a turn left running because the user's message no longer waits, or a question opened.
var errStopNotWanted = chatflow.ErrStopNotWanted

// userHoldLimit is long enough for most commands to end, and short enough that the user is not left waiting.
const userHoldLimit = chatflow.UserHoldLimit

// userFirstCheck reads the session once, since its kind never changes and the check runs whenever a turn settles.
func (s *Service) userFirstCheck(ctx context.Context, cfg StartConfig) func(context.Context) bool {
	if s.v2Orchestrator == nil {
		return nil
	}
	record := domain.SessionRecord{ID: cfg.SessionID, ProjectID: cfg.ProjectID, Kind: cfg.Kind}
	if s.sessions != nil {
		if stored, found, err := s.sessions.GetSession(ctx, cfg.SessionID); err == nil && found {
			record = stored
		}
	}
	if record.Kind != domain.KindOrchestrator {
		return nil
	}
	return func(ctx context.Context) bool { return s.v2Orchestrator(ctx, record) }
}

// steersIntoRunningTurn reports a send that would join a running turn, which waiting reports must not ride along with.
func (s *Service) steersIntoRunningTurn(ctx context.Context, id domain.SessionID) bool {
	controller, err := s.Controller(id)
	return err == nil && controller.busy() && controller.putsUserFirst(ctx)
}

func (c *Controller) putsUserFirst(ctx context.Context) bool {
	return c.userFirst != nil && c.userFirst(ctx)
}

func (c *Controller) goesFirst(ctx context.Context, msg ports.ChatUserMessage) bool {
	return domain.UserSentMessage(chatflow.NormalizeOrigin(msg.Origin), msg.SenderSessionID, msg.AuthoredByUser) && c.putsUserFirst(ctx)
}
