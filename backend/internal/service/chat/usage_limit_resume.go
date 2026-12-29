package chat

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ErrNoUsageLimitedTurn is a chat whose latest request did not stop at a usage limit.
var ErrNoUsageLimitedTurn = errors.New("no request of this chat waits at a usage limit. It may have been resumed already: check the chat before sending it again")

// ResumeSwitchPrompt goes with a usage-limited request resumed on another agent
// when its sender wrote nothing of their own. The handoff note marks each request the
// limit stopped; its "Unfinished request" is only the latest.
const ResumeSwitchPrompt = "The previous agent hit its usage limit before it could answer. Carry on with the unfinished request, and with any earlier request that stopped at the limit."

// ErrResumeMoved is a resume whose account or agent the session has since left.
var ErrResumeMoved = errors.New("the session is on another account or agent now, so its request was not run there. Check the chat before resuming it")

// ErrResumeQueued is a stopped request whose retry was recorded but not sent.
var ErrResumeQueued = errors.New("the request waits in the queue to run again and has not been sent yet. Check the chat before sending it again")

// ErrResumeStopped is a named request whose one retry has already failed too.
var ErrResumeStopped = errors.New("the request already ran again and stopped again. Check the chat before resuming it or sending it again")

// UsageLimitResume is what a resume was asked for. An empty field takes what the
// session has when it runs; a set one that no longer holds refuses the resume.
type UsageLimitResume struct {
	TurnID    string
	AccountID string
	Harness   domain.AgentHarness
}

// UsageLimitedTurn is the chat's latest request, when it stopped at a usage limit.
func (s *Service) UsageLimitedTurn(ctx context.Context, id domain.SessionID) (domain.ConversationTurn, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return domain.ConversationTurn{}, err
	}
	turn, limited, err := s.limitedTurn(ctx, id)
	if err == nil && !limited {
		err = ErrNoUsageLimitedTurn
	}
	return turn, err
}

// ResumeUsageLimitedTurn runs that request again, ahead of the messages queued
// behind it, as Resume does. A turn want names that already runs again is
// returned as it is, so every resume of one request shares one retry.
func (s *Service) ResumeUsageLimitedTurn(ctx context.Context, id domain.SessionID, want UsageLimitResume) (domain.ConversationTurn, error) {
	if want.TurnID == "" {
		if _, err := s.UsageLimitedTurn(ctx, id); err != nil {
			return domain.ConversationTurn{}, err
		}
	}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	defer release()
	controller.sendMu.Lock()
	defer controller.sendMu.Unlock()
	turnID, err := s.admitResumeLocked(ctx, controller, want)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	return resumeLocked(ctx, controller, turnID)
}

func resumeLocked(ctx context.Context, controller *Controller, turnID string) (domain.ConversationTurn, error) {
	turn, err := controller.retryTurnLocked(ctx, turnID, nil, LimitResolvedRetried)
	if err == nil && turn.State == domain.TurnStateQueued {
		turn, err = controller.sendQueuedRetryLocked(ctx, turnID, turn)
	}
	if err != nil && !errors.Is(err, ErrControllerHandoff) {
		err = controller.resumeErrorLocked(ctx, turnID, err)
	}
	if err != nil {
		return turn, err
	}
	switch turn.State {
	case domain.TurnStateCancelled:
		return turn, ErrNoUsageLimitedTurn
	case domain.TurnStateFailed:
		return turn, ErrResumeStopped
	}
	return turn, nil
}

// ResumeOnAgent switches to request's agent and runs the usage-limited turn it
// names there, ahead of the messages queued behind it. The resume is that turn's
// one retry: a retry still in the queue is the one sent, and a turn that already
// ran again, or was cancelled, refuses the switch.
func (s *Service) ResumeOnAgent(ctx context.Context, id domain.SessionID, request domain.ProviderSwitchRequest) (ProviderSwitchSendResult, error) {
	unlock, err := s.lockProviderSwitch(ctx, id)
	if err != nil {
		return ProviderSwitchSendResult{}, err
	}
	defer unlock()
	turn, err := s.UsageLimitedTurn(ctx, id)
	if err == nil && turn.ID != request.ResumeTurnID {
		err = ErrNoUsageLimitedTurn
	}
	if err != nil {
		return ProviderSwitchSendResult{}, err
	}
	if retry, retried, err := recordedRetry(ctx, s.store, turn.ConversationID, turn.ID); err != nil {
		return ProviderSwitchSendResult{}, err
	} else if retried && retry.State != domain.TurnStateQueued {
		return ProviderSwitchSendResult{}, ErrNoUsageLimitedTurn
	}
	msg, err := s.resumeSwitchMessage(ctx, id, request, ports.ChatUserMessage{Text: ResumeSwitchPrompt, Origin: domain.MessageOriginHuman}, false)
	if err != nil {
		return ProviderSwitchSendResult{}, err
	}
	resume := &switchResume{}
	defer resume.done.Store(true)
	ctx, raise := s.holdRaise(context.WithValue(ctx, resumeSwitchKey{}, resume))
	if err := s.switchProvider(ctx, id, request, &domain.ProviderSwitchResult{}, true); err != nil {
		return ProviderSwitchSendResult{}, err
	}
	result := ProviderSwitchSendResult{Switched: true}
	controller, release, err := s.workingController(ctx, id)
	if err != nil {
		return result, err
	}
	defer release()
	retry, err := controller.resumeOnTarget(ctx, turn.ID, msg)
	if err == nil {
		err = s.finishRaise(ctx, id, raise)
	}
	if err != nil {
		return result, err
	}
	result.Turn, result.State = retry, s.acceptedSwitchState(ctx, id)
	return result, nil
}

func (c *Controller) resumeOnTarget(ctx context.Context, sourceID string, msg ports.ChatUserMessage) (domain.ConversationTurn, error) {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	retry, err := c.recordResumeLocked(ctx, sourceID, msg)
	if err == nil {
		retry, err = c.sendQueuedRetryLocked(ctx, sourceID, retry)
	}
	if err != nil {
		return retry, c.resumeErrorLocked(ctx, sourceID, err)
	}
	return retry, nil
}

// recordResumeLocked saves msg as sourceID's one retry, unless it has one, and
// puts that retry ahead of the messages behind the source.
func (c *Controller) recordResumeLocked(ctx context.Context, sourceID string, msg ports.ChatUserMessage) (domain.ConversationTurn, error) {
	if c.handoffActive() {
		return domain.ConversationTurn{}, ErrControllerHandoff
	}
	retry, retried, err := recordedRetry(ctx, c.store, c.conversation.ID, sourceID)
	if err != nil {
		return retry, err
	}
	if !retried {
		content := ""
		if len(msg.Content) > 0 {
			encoded, err := json.Marshal(msg.Content)
			if err != nil {
				return retry, errors.Errorf("encode resumed request: %w", err)
			}
			content = string(encoded)
		}
		turnID := c.newID()
		created, err := c.store.AppendRetryUserMessage(ctx, c.conversation.ID, c.sessionID, c.generation, domain.ConversationMessage{
			ID: c.newID(), Text: msg.Text, Origin: msg.Origin, DeliveryContentJSON: content,
			ClientMessageID: retryClientMessagePrefix + turnID, ProviderSwitchJSON: msg.QueuedProviderSwitch,
		}, turnID, sourceID, c.now())
		if err != nil {
			return retry, errors.Errorf("record resumed request: %w", err)
		}
		if !created {
			return retry, ErrNoUsageLimitedTurn
		}
		if retry, err = c.store.TurnByID(ctx, turnID); err != nil {
			return retry, err
		}
	}
	if retry.State != domain.TurnStateQueued {
		return retry, ErrNoUsageLimitedTurn
	}
	c.pendingResume = nil
	return retry, c.store.PutQueuedTurnFirst(ctx, c.conversation.ID, retry.ID)
}

// resumeErrorLocked adds to err that turnID's retry was saved but never sent.
func (c *Controller) resumeErrorLocked(ctx context.Context, turnID string, err error) error {
	if retry, _, readErr := recordedRetry(context.WithoutCancel(ctx), c.store, c.conversation.ID, turnID); readErr == nil && retry.State == domain.TurnStateQueued {
		return errors.Join(ErrResumeQueued, err)
	}
	return err
}

// refuseQueuedResume refuses to send turnID again beside its own retry.
func (s *Service) refuseQueuedResume(ctx context.Context, id domain.SessionID, turnID string) error {
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return err
	}
	retry, retried, err := recordedRetry(ctx, s.store, conversation.ID, turnID)
	if err != nil || !retried || retry.State != domain.TurnStateQueued {
		return err
	}
	return &domain.ProviderSwitchError{
		Kind:   domain.ProviderSwitchRefusalUnsupported,
		Detail: "the request already waits in the queue to run again. Switch without resuming, then send a message: the queue goes with it",
		Cause:  ErrResumeQueued,
	}
}

func recordedRetry(ctx context.Context, store Store, conversationID, turnID string) (domain.ConversationTurn, bool, error) {
	retryID, retried, err := store.RetryTurnIDForSource(ctx, conversationID, turnID)
	if err != nil || !retried {
		return domain.ConversationTurn{}, false, err
	}
	retry, err := store.TurnByID(ctx, retryID)
	return retry, err == nil, err
}

// sendQueuedRetryLocked sends a recorded retry that never left the queue, ahead
// of the messages the stopped request still holds there.
func (c *Controller) sendQueuedRetryLocked(ctx context.Context, sourceID string, retry domain.ConversationTurn) (domain.ConversationTurn, error) {
	if c.busy() {
		return retry, ErrTurnRunning
	}
	if err := c.sendBlocked(ctx); err != nil {
		return retry, err
	}
	source, err := c.store.TurnByID(ctx, sourceID)
	if err != nil {
		return retry, err
	}
	queued, err := c.store.ListQueuedBatch(ctx, c.conversation.ID, 0)
	if err != nil && !errors.Is(err, domain.ErrNoQueuedTurn) {
		return retry, err
	}
	at := slices.IndexFunc(queued, func(turn domain.QueuedTurn) bool { return turn.TurnID == retry.ID })
	if at < 0 {
		return retry, ErrResumeQueued
	}
	msg, err := c.queuedBatchInput(ctx, queued[at:at+1], nil)
	if err != nil {
		return retry, err
	}
	msg.AuthoredByUser = queued[at].AuthoredByUser
	sent, err := c.dispatch(ctx, retry.ID, msg, c.now(), false, nil, nil)
	if err == nil {
		c.reportLimitResolved(source, LimitResolvedRetried)
	}
	return sent, err
}

// DrainQueuedOnAccount is DrainQueued, refused once a move takes the session off
// accountID. A request that failed, or may not have arrived, keeps the queue waiting.
func (s *Service) DrainQueuedOnAccount(ctx context.Context, id domain.SessionID, accountID string) error {
	controller, err := s.Controller(id)
	if err != nil {
		return err
	}
	controller.sendMu.Lock()
	defer controller.sendMu.Unlock()
	if err := s.stayedOnAccountLocked(ctx, controller, accountID); err != nil {
		return err
	}
	if store, ok := s.store.(usageLimitStore); ok {
		latest, err := store.LatestAutoResumeTurn(ctx, controller.conversation.ID)
		if err != nil && !errors.Is(err, domain.ErrNoConversationTurn) {
			return err
		}
		if err == nil && latest.State == domain.TurnStateFailed {
			return nil
		}
	}
	return controller.drainLockedWithLimit(ctx, true, 1)
}

// stayedOnAccountLocked refuses a session that is moving or no longer on
// accountID. A move cannot change the account until the caller releases sendMu:
// it takes that first.
func (s *Service) stayedOnAccountLocked(ctx context.Context, controller *Controller, accountID string) error {
	if _, moving, err := activeTransition(ctx, s.store, controller.sessionID); err != nil {
		return err
	} else if moving || controller.handoffActive() {
		return ErrControllerHandoff
	}
	if accountID == "" {
		return nil
	}
	s.handoffMu.Lock()
	accounts := s.handoff.accounts
	s.handoffMu.Unlock()
	if accounts == nil {
		return errors.New("the session's account cannot be read")
	}
	account, err := accounts.SessionAccountID(ctx, controller.sessionID, controller.harness)
	if err == nil && account != accountID {
		err = ErrResumeMoved
	}
	return err
}

// admitResumeLocked names the turn want resumes, or refuses it.
func (s *Service) admitResumeLocked(ctx context.Context, controller *Controller, want UsageLimitResume) (string, error) {
	if err := s.stayedOnAccountLocked(ctx, controller, want.AccountID); err != nil {
		return "", err
	}
	if want.Harness != "" && want.Harness != controller.harness {
		return "", ErrResumeMoved
	}
	if want.TurnID != "" {
		if _, retried, err := s.store.RetryTurnIDForSource(ctx, controller.conversation.ID, want.TurnID); err != nil {
			return "", err
		} else if retried {
			source, err := s.store.TurnByID(ctx, want.TurnID)
			if err == nil && source.UsageLimit == nil {
				err = ErrNoUsageLimitedTurn
			}
			return want.TurnID, err
		}
	}
	turn, limited, err := latestLimitedTurn(ctx, s.store, controller.conversation.ID)
	if err == nil && (!limited || (want.TurnID != "" && turn.ID != want.TurnID)) {
		err = ErrNoUsageLimitedTurn
	}
	return turn.ID, err
}

// ResumeWithPicks runs request's usage-limited turn again on the model, effort
// and permission mode it picks for the agent already running, or changes nothing,
// unless the request is left in the queue to run on those picks.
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
	defer release()
	// Held until the retry is sent, so it runs on these settings and undoing them
	// undoes nobody else's change.
	if err := controller.settingsGate.lock(ctx); err != nil {
		return result, true, err
	}
	defer controller.settingsGate.unlock()
	controller.sendMu.Lock()
	defer controller.sendMu.Unlock()
	admitted, err := s.admitResumeLocked(ctx, controller, UsageLimitResume{Harness: request.TargetHarness})
	if err == nil && admitted != request.ResumeTurnID {
		err = ErrNoUsageLimitedTurn
	}
	if err == nil && controller.busy() {
		err = ErrTurnRunning
	}
	if err != nil {
		return result, true, err
	}
	previous := controller.Settings()
	picked, err := pickedSettings(ctx, controller, request)
	if err != nil {
		return result, true, err
	}
	owner := domain.SessionConversationOwner(id)
	ctx, raise := s.holdRaise(context.WithValue(ctx, personPickKey{}, request.PickedByPerson))
	if request.PermissionMode != "" {
		if err := s.savePickedMode(ctx, controller, request.PermissionMode, true); err != nil {
			return result, true, err
		}
	}
	if picked != previous {
		if _, err := s.setTurnSettingsLocked(ctx, controller, owner, picked); err != nil {
			return result, true, picksRefused(request, err)
		}
		result.SettingsUpdated = true
	}
	_, err = resumeLocked(ctx, controller, admitted)
	// A retry left in the queue keeps the picks it was asked to run on.
	if err != nil && result.SettingsUpdated && !errors.Is(err, ErrResumeQueued) {
		previous.ApprovalMode = controller.currentLimit(ctx)(previous.ApprovalMode)
		_, undo := s.setTurnSettingsLocked(context.WithoutCancel(ctx), controller, owner, previous)
		err = errors.Join(err, undo)
	}
	if err == nil {
		err = s.finishRaiseLocked(ctx, controller, raise)
	}
	return result, true, err
}

// latestLimitedTurn is the conversation's latest request, when a usage limit
// stopped it and nothing has run since.
func latestLimitedTurn(ctx context.Context, turns Store, conversationID string) (domain.ConversationTurn, bool, error) {
	store, ok := turns.(usageLimitStore)
	if !ok {
		return domain.ConversationTurn{}, false, nil
	}
	latest, err := store.LatestAutoResumeTurn(ctx, conversationID)
	if errors.Is(err, domain.ErrNoConversationTurn) {
		return domain.ConversationTurn{}, false, nil
	}
	if err != nil || latest.State != domain.TurnStateFailed || latest.UsageLimit == nil || latest.RolledBackAt != nil {
		return domain.ConversationTurn{}, false, err
	}
	return latest, true, nil
}

// ResumePending reports whether the usage-limited turnID still waits to run
// again, also when its retry is recorded but was never sent.
func (s *Service) ResumePending(ctx context.Context, id domain.SessionID, turnID string) (bool, error) {
	turn, limited, err := s.limitedTurn(ctx, id)
	if err != nil || !limited || turn.ID != turnID {
		return false, err
	}
	retry, retried, err := recordedRetry(ctx, s.store, turn.ConversationID, turnID)
	return err == nil && (!retried || retry.State == domain.TurnStateQueued), err
}

// QueueWaitsForResume reports whether the chat's queue waits behind a request a
// usage limit stopped. A message queued at or after since ends the wait: its
// sender expects it to be delivered now.
func (s *Service) QueueWaitsForResume(ctx context.Context, id domain.SessionID, since time.Time) (bool, error) {
	turn, limited, err := s.limitedTurn(ctx, id)
	if err != nil || !limited {
		return false, err
	}
	queued, err := s.store.ListQueuedBatch(ctx, turn.ConversationID, 0)
	if errors.Is(err, domain.ErrNoQueuedTurn) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	for _, message := range queued {
		waiting, err := s.store.TurnByID(ctx, message.TurnID)
		if err != nil {
			return false, err
		}
		if !waiting.RequestedAt.Before(since) {
			return false, nil
		}
	}
	return true, nil
}
