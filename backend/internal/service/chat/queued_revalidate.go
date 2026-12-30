package chat

import (
	"context"
	"sync"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// QueuedDeliveryCheck reports whether an automated message queued for a
// session, identified by its client message id, no longer applies and should
// be dropped instead of delivered, with a short reason for the log.
//
// AO's PR reaction nudges (failing CI, a merge conflict, review feedback) are
// decided when the observer sees the condition, but a Chat session that is
// mid-turn only delivers them when that turn ends, which can be many minutes
// later. By then the thread may be resolved or the PR merged or closed
// (#9596), so the queue asks again just before delivery. An error or an
// unknown id leaves the message to be delivered as before.
type QueuedDeliveryCheck func(ctx context.Context, sessionID domain.SessionID, clientMessageID string) (stale bool, reason string, err error)

// QueuedDeliveryDropped is told about a queued automated message the check
// reported stale and the queue then cancelled, so the sender can forget that it
// counted the message as sent: it never reached the agent.
type QueuedDeliveryDropped func(ctx context.Context, sessionID domain.SessionID, clientMessageID string) error

// CISteerTurnEndedHook is told the client message ids of CI nudges steered into a turn once that turn completes.
type CISteerTurnEndedHook func(ctx context.Context, sessionID domain.SessionID, clientMessageIDs []string)

// queuedDeliveryCheckSlot holds the hooks late-bound by the daemon, read by
// controllers that may already exist when they are set.
type queuedDeliveryCheckSlot struct {
	mu               sync.RWMutex
	check            QueuedDeliveryCheck
	dropped          QueuedDeliveryDropped
	ciSteerTurnEnded CISteerTurnEndedHook
}

func (s *queuedDeliveryCheckSlot) get() (QueuedDeliveryCheck, QueuedDeliveryDropped) {
	if s == nil {
		return nil, nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.check, s.dropped
}

func (s *queuedDeliveryCheckSlot) getCISteerTurnEnded() CISteerTurnEndedHook {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ciSteerTurnEnded
}

// SetCISteerTurnEndedHook late-binds the post-turn verification hook for steered CI nudges.
func (s *Service) SetCISteerTurnEndedHook(hook CISteerTurnEndedHook) {
	s.queuedDeliveryCheck.mu.Lock()
	defer s.queuedDeliveryCheck.mu.Unlock()
	s.queuedDeliveryCheck.ciSteerTurnEnded = hook
}

// SetQueuedDeliveryCheck late-binds the check every session's queue consults
// before it dispatches a queued automated message, and the hook told about each
// message it then drops (either may be nil). The lifecycle manager that
// answers them is built after the Chat service, so this cannot be a
// constructor argument. A nil check turns the revalidation off.
func (s *Service) SetQueuedDeliveryCheck(check QueuedDeliveryCheck, dropped QueuedDeliveryDropped) {
	s.queuedDeliveryCheck.mu.Lock()
	defer s.queuedDeliveryCheck.mu.Unlock()
	s.queuedDeliveryCheck.check = check
	s.queuedDeliveryCheck.dropped = dropped
}

// dropStaleQueuedAutomation cancels queued automated messages the delivery
// check reports no longer apply. It runs just before the queue is claimed for
// dispatch, by a drain or by a steer that folds the queue into its message,
// and only ever touches undispatched rows: a row another path already claimed
// fails the cancel and is left alone. Messages a person wrote are never
// checked.
func (c *Controller) dropStaleQueuedAutomation(ctx context.Context) {
	check, dropped := c.queuedDeliveryCheck.get()
	if check == nil {
		return
	}
	queued, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	if err != nil {
		if !errors.Is(err, domain.ErrNoQueuedTurn) {
			c.log.Warn("chat: list queue to revalidate automated messages", "session", c.sessionID, "error", err)
		}
		return
	}
	for _, row := range queued {
		if row.ClientMessageID == "" || row.AuthoredByUser || normalizeOrigin(row.Origin) == domain.MessageOriginHuman {
			continue
		}
		stale, reason, err := check(ctx, c.sessionID, row.ClientMessageID)
		if err != nil {
			c.log.Warn("chat: revalidate queued automated message; delivering it", "session", c.sessionID, "turn", row.TurnID, "error", err)
			continue
		}
		if !stale {
			continue
		}
		if err := c.store.CancelQueuedTurnByID(ctx, c.conversation.ID, row.TurnID, c.now()); err != nil {
			c.log.Warn("chat: drop stale queued automated message", "session", c.sessionID, "turn", row.TurnID, "error", err)
			continue
		}
		c.log.Info("chat: dropped queued automated message that no longer applies",
			"session", c.sessionID, "turn", row.TurnID, "clientMessageId", row.ClientMessageID, "reason", reason)
		if dropped != nil {
			if err := dropped(ctx, c.sessionID, row.ClientMessageID); err != nil {
				c.log.Warn("chat: report dropped queued automated message", "session", c.sessionID, "turn", row.TurnID, "error", err)
			}
		}
	}
}
