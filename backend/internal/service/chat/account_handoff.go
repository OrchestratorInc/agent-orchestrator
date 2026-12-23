package chat

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// AccountHandoffEvent is the thread note event of an automatic usage-limit account move.
const AccountHandoffEvent = "account.limit_handoff"

const (
	accountHandoffWindow  = 10 * time.Minute
	accountHandoffGiveUp  = 10 * time.Minute
	accountHandoffBackoff = 15 * time.Second
	accountHandoffWorkers = 4

	accountHandoffRetrySent    = "sent"
	accountHandoffRetrySkipped = "skipped"

	limitAgentFallbackPrompt = "The previous agent hit its usage limit before it could answer. Carry on with the unfinished request from your handoff note."
)

type accountHandoffStore interface {
	AccountHandoffCandidateTurns(context.Context, time.Time) ([]domain.ConversationTurn, error)
	GetSessionInterfaceTransition(context.Context, string) (domain.SessionInterfaceTransition, bool, error)
	ListPendingSessionInterfaceTransitionMessages(context.Context, string) ([]domain.SessionInterfaceTransitionMessage, error)
}

// AccountHandoffAccounts reads accounts and their native limits.
type AccountHandoffAccounts interface {
	SessionAccountID(context.Context, domain.SessionID, domain.AgentHarness) (string, error)
	HandoffTarget(context.Context, domain.SessionID, domain.AgentHarness, string) (string, error)
}

// AccountHandoffMover starts Session Manager's durable account move.
type AccountHandoffMover interface {
	StartAccountTransition(context.Context, domain.SessionID, string, domain.SessionInterfaceTransitionPolicy) (domain.SessionInterfaceTransition, error)
}

type accountHandoffDeps struct {
	enabled        func(context.Context) bool
	fallbackAgents func(context.Context) []domain.AgentHarness
	accounts       AccountHandoffAccounts
	mover          AccountHandoffMover
}

type accountHandoff struct {
	turnID         string
	conversationID string
	sessionID      domain.SessionID
	agentOnly      bool
	accountPath    bool

	busy      bool
	done      bool
	releasing bool
	retryAt   time.Time
	moved     atomic.Bool

	targetAccount string
	transitionID  string
	stepAt        time.Time
}

// SetAccountHandoff wires the automatic usage-limit account handoff.
func (s *Service) SetAccountHandoff(enabled func(context.Context) bool, accounts AccountHandoffAccounts, mover AccountHandoffMover) {
	s.handoffMu.Lock()
	defer s.handoffMu.Unlock()
	fallbackAgents := s.handoff.fallbackAgents
	s.handoff = accountHandoffDeps{enabled: enabled, fallbackAgents: fallbackAgents, accounts: accounts, mover: mover}
	s.handoffSince = s.now()
}

// SetLimitAgentFallbacks wires the agents a usage-limited Chat session
// switches to, in the order to try them, when no account of its own agent has
// room.
func (s *Service) SetLimitAgentFallbacks(agents func(context.Context) []domain.AgentHarness) {
	s.handoffMu.Lock()
	defer s.handoffMu.Unlock()
	s.handoff.fallbackAgents = agents
}

func (d accountHandoffDeps) fallbacks(ctx context.Context) []domain.AgentHarness {
	if d.fallbackAgents == nil {
		return nil
	}
	return d.fallbackAgents(ctx)
}

// fallbackBeyond reports whether the fallback list names an agent other than
// current, the one a session could switch to.
func fallbackBeyond(agents []domain.AgentHarness, current domain.AgentHarness) bool {
	for _, agent := range agents {
		if agent != current {
			return true
		}
	}
	return false
}

// AccountHandoffIdle reports whether no account handoff is being claimed, is
// running, or waits for its next step, so the loop that drives them may rest
// while handoff is off. A finished handoff kept only to avoid repeating it
// does not count.
func (s *Service) AccountHandoffIdle() bool {
	s.handoffMu.Lock()
	defer s.handoffMu.Unlock()
	if s.handoffScanning {
		return false
	}
	for _, h := range s.handoffs {
		if !h.done {
			return false
		}
	}
	return true
}

// HandoffUsageLimitedTurns advances the automatic usage-limit account handoffs by one step.
func (s *Service) HandoffUsageLimitedTurns(ctx context.Context) error {
	store, ok := s.store.(accountHandoffStore)
	s.handoffMu.Lock()
	deps := s.handoff
	if !ok || deps.accounts == nil || deps.mover == nil || deps.enabled == nil || s.handoffScanning {
		s.handoffMu.Unlock()
		return nil
	}
	s.handoffScanning = true
	s.handoffMu.Unlock()

	var claimed []*accountHandoff
	var err error
	if deps.enabled(ctx) || len(deps.fallbacks(ctx)) > 0 {
		claimed, err = s.claimAccountHandoffs(ctx, store, deps)
	}
	s.handoffMu.Lock()
	s.handoffScanning = false
	if s.handoffs == nil {
		s.handoffs = map[string]*accountHandoff{}
	}
	for _, h := range claimed {
		s.handoffs[h.turnID] = h
	}
	if err != nil || ctx.Err() != nil {
		s.handoffMu.Unlock()
		return errors.Join(err, ctx.Err())
	}
	now := s.now()
	var mine []*accountHandoff
	running := 0
	for id, h := range s.handoffs {
		switch {
		case h.busy:
			running++
		case h.done && now.After(h.stepAt.Add(accountHandoffWindow)):
			delete(s.handoffs, id)
		case !h.done && !h.retryAt.After(now):
			mine = append(mine, h)
		}
	}
	if free := max(accountHandoffWorkers-running, 0); len(mine) > free {
		mine = mine[:free]
	}
	for _, h := range mine {
		h.busy = true
	}
	s.handoffMu.Unlock()

	failures := make(chan error, len(mine))
	var workers sync.WaitGroup
	for _, h := range mine {
		workers.Go(func() {
			done, err := s.stepAccountHandoff(ctx, store, deps, h)
			s.handoffMu.Lock()
			h.busy, h.done = false, done
			h.retryAt = time.Time{}
			if err != nil && ctx.Err() == nil {
				h.retryAt = s.now().Add(accountHandoffBackoff)
			}
			s.handoffMu.Unlock()
			if err != nil {
				failures <- errors.Errorf("account handoff %s: %w", h.turnID, err)
			}
		})
	}
	workers.Wait()
	close(failures)
	var errs []error
	for err := range failures {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

// MoveUsageLimitedSession starts an account move and reports whether it started.
func (s *Service) MoveUsageLimitedSession(ctx context.Context, id domain.SessionID) bool {
	s.mu.RLock()
	own := s.usageLimitAccounts
	s.mu.RUnlock()
	s.handoffMu.Lock()
	deps := s.handoff
	s.handoffMu.Unlock()
	if own == nil || deps.enabled == nil || deps.accounts == nil || deps.mover == nil || !deps.enabled(ctx) {
		return false
	}
	record, err := s.requireChatSession(ctx, id)
	if err != nil {
		return false
	}
	model := ""
	if conversation, err := s.store.ConversationForSession(ctx, id); err == nil {
		model = conversation.Settings.Model
	}
	provider, _ := domain.AgentAccountProviderFor(record.Harness)
	_, limits, limitsErr := own.SessionLimits(ctx, id, record.Harness, true)
	if room, _ := limits.HandoffHeadroom(provider, model); limitsErr == nil && room > 0 {
		s.log.Info("account handoff: usage-limited resume stays; its account has room", "session", id, "room", room)
		return false
	}
	target, err := deps.accounts.HandoffTarget(ctx, id, record.Harness, model)
	if err != nil || target == "" {
		s.log.Info("account handoff: usage-limited resume stays", "session", id, "error", err, "limitsError", limitsErr)
		return false
	}
	if _, err := deps.mover.StartAccountTransition(ctx, id, target, domain.SessionInterfaceTransitionDrain); err != nil {
		s.log.Warn("account handoff: usage-limited resume could not move", "session", id, "target", target, "error", err)
		return false
	}
	s.log.Info("account handoff: usage-limited resume moves", "session", id, "target", target)
	return true
}

func (s *Service) claimAccountHandoffs(ctx context.Context, store accountHandoffStore, deps accountHandoffDeps) ([]*accountHandoff, error) {
	s.handoffMu.Lock()
	since := s.handoffSince
	s.handoffMu.Unlock()
	if recent := s.now().Add(-accountHandoffWindow); recent.After(since) {
		since = recent
	}
	turns, err := store.AccountHandoffCandidateTurns(ctx, since)
	if err != nil {
		return nil, err
	}
	accountsOn := deps.enabled(ctx)
	fallbacks := deps.fallbacks(ctx)
	var claimed []*accountHandoff
	for _, turn := range turns {
		if turn.UsageLimit == nil {
			continue
		}
		s.handoffMu.Lock()
		_, seen := s.handoffs[turn.ID]
		s.handoffMu.Unlock()
		if seen {
			continue
		}
		record, found, err := s.sessions.GetSession(ctx, turn.HandledBySessionID)
		if err != nil {
			return claimed, err
		}
		if !found {
			continue
		}
		agentOnly := !accountsOn
		if _, accounts := domain.AgentAccountProviderFor(record.Harness); !accounts {
			agentOnly = true
		} else if account, err := deps.accounts.SessionAccountID(ctx, record.ID, record.Harness); accountsOn && (err != nil || account == "") {
			s.log.Debug("account handoff: session account unavailable", "session", record.ID, "error", err)
			agentOnly = true
		}
		if agentOnly && !fallbackBeyond(fallbacks, record.Harness) {
			continue
		}
		claimed = append(claimed, &accountHandoff{turnID: turn.ID, conversationID: turn.ConversationID, sessionID: record.ID, agentOnly: agentOnly, stepAt: s.now()})
	}
	return claimed, nil
}

func (s *Service) stepAccountHandoff(ctx context.Context, store accountHandoffStore, deps accountHandoffDeps, h *accountHandoff) (bool, error) {
	switch {
	case h.releasing:
		return s.releaseAccountHandoffQueue(ctx, h)
	case h.transitionID == "":
		return s.selectAccountHandoff(ctx, store, deps, h)
	case !h.moved.Load():
		return s.settleAccountHandoffMove(ctx, store, deps, h)
	}
	return s.retryAccountHandoff(ctx, store, deps, h)
}

func (s *Service) selectAccountHandoff(ctx context.Context, store accountHandoffStore, deps accountHandoffDeps, h *accountHandoff) (bool, error) {
	source, err := s.store.TurnByID(ctx, h.turnID)
	if errors.Is(err, domain.ErrNoConversationTurn) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	record, err := s.requireChatSession(ctx, h.sessionID)
	if err == nil {
		err = validateUsageLimitSession(record)
	}
	if err == nil {
		err = actionableUsageLimitTurn(ctx, s.store, source)
	}
	if err != nil {
		if permanentUsageLimitResumeError(err) {
			return true, nil
		}
		return s.giveUpAfter(h, err)
	}
	if h.agentOnly || !deps.enabled(ctx) {
		switched, err := s.switchToFallbackAgent(ctx, deps, h, source)
		if switched {
			return true, nil
		}
		if err != nil && s.retryAgentFallback(h, err) {
			return false, err
		}
		if err != nil {
			s.log.Info("agent fallback: usage-limited session stays on its agent", "session", h.sessionID, "turn", h.turnID, "error", err)
		}
		if h.accountPath && deps.enabled(ctx) {
			if err := s.armUsageLimitFallback(ctx, source); err != nil {
				return s.giveUpAfter(h, err)
			}
		}
		return true, nil
	}
	if source.RetryOfTurnID != "" && s.accountHandoffRetried(source.RetryOfTurnID) {
		return s.stayOnAccount(ctx, deps, h, source, "The retry on the new account was refused for a usage limit too.")
	}
	model := ""
	if conversation, err := s.store.ConversationForSession(ctx, h.sessionID); err == nil {
		model = conversation.Settings.Model
	}
	target, err := deps.accounts.HandoffTarget(ctx, h.sessionID, record.Harness, model)
	if errors.Is(err, ports.ErrAgentAccountChanged) {
		return true, nil
	}
	if err != nil {
		return s.giveUpAfter(h, err)
	}
	if target == "" {
		return s.stayOnAccount(ctx, deps, h, source, "No other signed-in account has room for this request.")
	}
	if !deps.enabled(ctx) {
		return true, nil
	}
	transition, err := deps.mover.StartAccountTransition(ctx, h.sessionID, target, domain.SessionInterfaceTransitionDrain)
	if err != nil {
		return s.stayOnAccount(ctx, deps, h, source, "could not start the move: "+err.Error())
	}
	h.targetAccount, h.transitionID, h.stepAt = transition.TargetAccountID, transition.ID, s.now()
	return s.settleAccountHandoffMove(ctx, store, deps, h)
}

func (s *Service) accountHandoffRetried(turnID string) bool {
	s.handoffMu.Lock()
	defer s.handoffMu.Unlock()
	prior, found := s.handoffs[turnID]
	return found && prior.moved.Load()
}

func (s *Service) settleAccountHandoffMove(ctx context.Context, store accountHandoffStore, deps accountHandoffDeps, h *accountHandoff) (bool, error) {
	transition, found, err := store.GetSessionInterfaceTransition(ctx, h.transitionID)
	if err != nil {
		return false, err
	}
	if !found {
		return true, nil
	}
	if !transition.Phase.Terminal() {
		return false, nil
	}
	if transition.Phase != domain.SessionInterfaceTransitionCompleted {
		if transition.Phase == domain.SessionInterfaceTransitionFailed {
			source, err := s.store.TurnByID(ctx, h.turnID)
			if err == nil {
				err = s.armUsageLimitFallback(ctx, source)
			}
			if err != nil && !permanentUsageLimitResumeError(err) {
				return s.giveUpAfter(h, err)
			}
		}
		s.log.Info("account handoff: move did not commit", "session", h.sessionID, "turn", h.turnID, "phase", transition.Phase)
		return true, nil
	}
	if on, err := s.onHandoffTarget(ctx, deps, h); err != nil || !on {
		if err == nil {
			return s.releaseAccountHandoffQueue(ctx, h)
		}
		return err == nil, err
	}
	if err := s.noteAccountHandoff(ctx, h, ""); err != nil {
		return false, err
	}
	h.stepAt = s.now()
	h.moved.Store(true)
	return s.retryAccountHandoff(ctx, store, deps, h)
}

func (s *Service) onHandoffTarget(ctx context.Context, deps accountHandoffDeps, h *accountHandoff) (bool, error) {
	record, found, err := s.sessions.GetSession(ctx, h.sessionID)
	if err != nil || !found {
		return false, err
	}
	bound, err := deps.accounts.SessionAccountID(ctx, h.sessionID, record.Harness)
	return err == nil && bound == h.targetAccount, err
}

func (s *Service) noteAccountHandoff(ctx context.Context, h *accountHandoff, retry string) error {
	source, err := s.store.TurnByID(ctx, h.turnID)
	if err != nil {
		return err
	}
	fields := map[string]string{"event": AccountHandoffEvent, "accountId": h.targetAccount}
	if retry != "" {
		fields["retry"] = retry
	}
	detail, err := json.Marshal(fields)
	if err != nil {
		return errors.Errorf("encode account handoff: %w", err)
	}
	return s.store.UpsertActivity(ctx, h.conversationID, source.ProviderTurnID, domain.ConversationActivity{
		ID:             s.newID(),
		Kind:           domain.ActivityKindSystem,
		Status:         domain.ActivityStatusCompleted,
		Summary:        "Moved to another account",
		Detail:         detail,
		ProviderItemID: "account-handoff:" + h.turnID,
	}, s.now())
}

func (s *Service) recordAccountHandoffRetry(ctx context.Context, h *accountHandoff, retry string) {
	if err := s.noteAccountHandoff(ctx, h, retry); err != nil {
		s.log.Warn("account handoff: note not updated", "session", h.sessionID, "turn", h.turnID, "retry", retry, "error", err)
	}
}

func (s *Service) releaseAccountHandoffQueue(ctx context.Context, h *accountHandoff) (bool, error) {
	h.releasing = true
	if holds, ok := s.store.(queueHoldStore); ok {
		if err := holds.ReleaseConversationQueueHeldBy(ctx, h.conversationID, h.turnID); err != nil {
			return false, err
		}
	}
	if err := s.DrainQueued(ctx, h.sessionID); err != nil && !errors.Is(err, ErrNoController) {
		s.log.Warn("account handoff: queued messages not drained", "session", h.sessionID, "turn", h.turnID, "error", err)
	}
	return true, nil
}

func (s *Service) retryAccountHandoff(ctx context.Context, store accountHandoffStore, deps accountHandoffDeps, h *accountHandoff) (bool, error) {
	if on, err := s.onHandoffTarget(ctx, deps, h); err != nil {
		return false, err
	} else if !on {
		s.recordAccountHandoffRetry(ctx, h, accountHandoffRetrySkipped)
		return s.releaseAccountHandoffQueue(ctx, h)
	}
	if pending, err := store.ListPendingSessionInterfaceTransitionMessages(ctx, h.transitionID); err != nil {
		return false, err
	} else if len(pending) > 0 {
		return s.giveUpRetry(ctx, h, errors.New("messages sent during the move are still being delivered"))
	}
	attemptCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
	err := s.retryAccountHandoffOnController(attemptCtx, h)
	cancel()
	if err == nil {
		s.recordAccountHandoffRetry(ctx, h, accountHandoffRetrySent)
		return true, nil
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if permanentUsageLimitResumeError(err) {
		s.log.Info("account handoff: retry withdrawn", "session", h.sessionID, "turn", h.turnID, "error", err)
		s.recordAccountHandoffRetry(ctx, h, accountHandoffRetrySkipped)
		return s.releaseAccountHandoffQueue(ctx, h)
	}
	return s.giveUpRetry(ctx, h, err)
}

func (s *Service) giveUpRetry(ctx context.Context, h *accountHandoff, cause error) (bool, error) {
	done, err := s.giveUpAfter(h, cause)
	if done {
		s.recordAccountHandoffRetry(ctx, h, accountHandoffRetrySkipped)
		return s.releaseAccountHandoffQueue(ctx, h)
	}
	return done, err
}

func (s *Service) retryAccountHandoffOnController(ctx context.Context, h *accountHandoff) error {
	controller, release, err := s.workingController(ctx, h.sessionID)
	if err != nil {
		return err
	}
	defer release()
	_, err = controller.retryAccountHandoffTurn(ctx, h.turnID)
	return err
}

func actionableUsageLimitTurn(ctx context.Context, turns Store, source domain.ConversationTurn) error {
	store, ok := turns.(usageLimitStore)
	if !ok {
		return ErrUsageLimitAutoResumeInvalid
	}
	if source.State != domain.TurnStateFailed || source.RolledBackAt != nil || source.UsageLimit == nil {
		return errors.Errorf("%w: this turn is not an actionable usage-limit failure", ErrUsageLimitAutoResumeInvalid)
	}
	return validateUsageLimitRetry(ctx, turns, store, source, false)
}

func (c *Controller) retryAccountHandoffTurn(ctx context.Context, turnID string) (domain.ConversationTurn, error) {
	if !c.sendMu.TryLock() {
		return domain.ConversationTurn{}, ErrTurnRunning
	}
	defer c.sendMu.Unlock()
	source, err := c.store.TurnByID(ctx, turnID)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	if source.ConversationID != c.conversation.ID || source.HandledBySessionID != c.sessionID {
		return domain.ConversationTurn{}, ErrUsageLimitAutoResumeInvalid
	}
	if err := actionableUsageLimitTurn(ctx, c.store, source); err != nil {
		return domain.ConversationTurn{}, err
	}
	return c.retryTurnLocked(ctx, turnID, false, LimitResolvedSwitchedLogin)
}

func (s *Service) stayOnAccount(ctx context.Context, deps accountHandoffDeps, h *accountHandoff, source domain.ConversationTurn, detail string) (bool, error) {
	switched, err := s.switchToFallbackAgent(ctx, deps, h, source)
	if switched {
		return true, nil
	}
	if err != nil && s.retryAgentFallback(h, err) {
		h.agentOnly, h.accountPath = true, true
		return false, err
	}
	if err != nil {
		s.log.Info("agent fallback: usage-limited session stays on its agent", "session", h.sessionID, "turn", h.turnID, "error", err)
	}
	if err := s.armUsageLimitFallback(ctx, source); err != nil {
		return s.giveUpAfter(h, err)
	}
	s.log.Info("account handoff: session stays", "session", source.HandledBySessionID, "turn", source.ID, "detail", detail)
	return true, nil
}

// fallbackChainWindow bounds how far back a chain of fallback switches counts:
// an agent left for its usage limit longer ago than this may have room again.
const fallbackChainWindow = 12 * time.Hour

const limitAgentFallbackKeyPrefix = "limit-agent-fallback:"

// switchToFallbackAgent moves a usage-limited Chat session to the first agent
// on the user's fallback list that it is not on and has not just left for its
// usage limit, and resumes the refused request there, as the Resume on
// another agent action does. An agent that is not installed, not signed in or
// cannot take the request is passed over for the next. It reports whether a
// switch ran.
func (s *Service) switchToFallbackAgent(ctx context.Context, deps accountHandoffDeps, h *accountHandoff, source domain.ConversationTurn) (bool, error) {
	agents := deps.fallbacks(ctx)
	if len(agents) == 0 {
		return false, nil
	}
	record, err := s.requireChatSession(ctx, source.HandledBySessionID)
	if err != nil {
		return false, err
	}
	handoff, err := s.resumeHandoff(ctx, record.ID, source.ID)
	if err != nil {
		return false, err
	}
	if handoff.sent {
		return true, nil
	}
	chain, err := s.fallbackChain(ctx, record.ID, source.ID)
	if err != nil {
		return false, err
	}
	if chain.pending {
		// The switch for this refusal went through and only its request is
		// still to send, on the agent the chat is on now.
		return s.switchToAgent(ctx, record, source, record.Harness)
	}
	var lastErr error
	for _, target := range agents {
		if target == record.Harness || chain.limited[target] {
			continue
		}
		switched, err := s.switchToAgent(ctx, record, source, target)
		if switched {
			return true, nil
		}
		if err == nil {
			continue
		}
		lastErr = err
		if fallbackTargetUnavailable(err) {
			s.log.Info("agent fallback: passing over an agent that cannot take the chat", "session", record.ID, "turn", source.ID, "agent", target, "error", err)
			continue
		}
		if s.retryAgentFallback(h, err) {
			return false, err
		}
	}
	return false, lastErr
}

// switchToAgent switches the chat to target and sends the refused request
// there. It reports whether the switch ran.
func (s *Service) switchToAgent(ctx context.Context, record domain.SessionRecord, source domain.ConversationTurn, target domain.AgentHarness) (bool, error) {
	key := limitAgentFallbackKeyPrefix + source.ID
	request := domain.ProviderSwitchRequest{TargetHarness: target, IdempotencyKey: key, ResumeTurnID: source.ID}
	msg := ports.ChatUserMessage{Text: limitAgentFallbackPrompt, ClientMessageID: key}
	if result, err := s.SwitchProviderAndSend(ctx, record.ID, request, msg); err != nil {
		// A send that failed after the switch stays on the new agent's timeline as
		// a failed message. It is not sent again, by AO or by Retry: the agent may
		// have received it. Any next message carries on, as the agent has the
		// request in its handoff note.
		if handoff, readErr := s.resumeHandoff(ctx, record.ID, source.ID); !result.Switched || readErr != nil || !handoff.sent {
			return false, err
		}
		s.log.Warn("agent fallback: switched agent but the request failed to send", "session", record.ID, "turn", source.ID, "to", target, "error", err)
		return true, nil
	}
	s.log.Info("agent fallback: usage-limited session switched agent", "session", record.ID, "turn", source.ID, "from", record.Harness, "to", target)
	return true, nil
}

// fallbackTargetUnavailable reports whether a switch failed because of the
// target agent itself, not installed, signed out or unable to take the
// request, so the next agent on the list is worth trying at once.
func fallbackTargetUnavailable(err error) bool {
	if errors.Is(err, ports.ErrChatAuthRequired) {
		return true
	}
	var refusal *domain.ProviderSwitchError
	if errors.As(err, &refusal) {
		return refusal.Kind == domain.ProviderSwitchRefusalUnavailable || refusal.Kind == domain.ProviderSwitchRefusalUnsupported
	}
	return false
}

type agentFallbackChain struct {
	// pending is set when the fallback already switched the chat for this
	// refusal but its request was not sent yet, so sending it again is due.
	pending bool
	// limited are the agents the chat just left for usage limits that have not
	// reset: the sources of the unbroken run of fallback switches that brought
	// in its current agent. A switch the user made ends the run.
	limited map[domain.AgentHarness]bool
}

func (s *Service) fallbackChain(ctx context.Context, id domain.SessionID, turnID string) (agentFallbackChain, error) {
	chain := agentFallbackChain{limited: map[domain.AgentHarness]bool{}}
	if s.reader == nil {
		return chain, nil
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return chain, err
	}
	rows, err := s.reader.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		return chain, err
	}
	newest := true
	for index := len(rows.Activities) - 1; index >= 0; index-- {
		activity := rows.Activities[index]
		var marker providerSwitchActivityDetail
		if json.Unmarshal(activity.Detail, &marker) != nil || (marker.Event != "provider_switch" && marker.Event != "context_reset") {
			continue
		}
		if newest {
			newest = false
			if marker.BranchID == conversation.ActiveBranchID && marker.ResumeTurnID == turnID {
				chain.pending = true
				return chain, nil
			}
		}
		if marker.Event != "provider_switch" || !strings.HasPrefix(activity.RequestID, limitAgentFallbackKeyPrefix) || s.now().Sub(activity.CreatedAt) > fallbackChainWindow {
			break
		}
		refused, err := s.store.TurnByID(ctx, marker.ResumeTurnID)
		if err != nil {
			return chain, err
		}
		if !limitResetSince(refused.UsageLimit, activity.CreatedAt, s.now()) {
			chain.limited[marker.SourceHarness] = true
		}
	}
	return chain, nil
}

// limitResetSince reports whether a limit the chat left at left has reset by
// now. A reset already past when the chat left says nothing about the limit,
// and trusting it would let two limited agents hand a request back and forth.
func limitResetSince(limit *domain.ConversationUsageLimit, left, now time.Time) bool {
	return limit != nil && limit.ResetsAt != nil && limit.ResetsAt.After(left) && !limit.ResetsAt.After(now)
}

// retryAgentFallback reports whether a failed agent fallback should be tried
// again: the cause may pass and the handoff has not run out of time.
func (s *Service) retryAgentFallback(h *accountHandoff, err error) bool {
	if s.now().Sub(h.stepAt) >= accountHandoffGiveUp {
		return false
	}
	if errors.Is(err, errSwitchCapabilityProbe) {
		return true
	}
	if permanentUsageLimitResumeError(err) {
		return false
	}
	var refusal *domain.ProviderSwitchError
	if errors.As(err, &refusal) {
		switch refusal.Kind {
		case domain.ProviderSwitchRefusalUnsupported, domain.ProviderSwitchRefusalRecoveryRequired, domain.ProviderSwitchRefusalAlreadyActive:
			return false
		}
	}
	return true
}

func (s *Service) armUsageLimitFallback(ctx context.Context, source domain.ConversationTurn) error {
	if source.UsageLimit == nil || source.UsageLimit.AutoResume {
		return nil
	}
	if source.UsageLimit.ResetsAt == nil {
		if err := s.resolveTurnUsageLimitReset(ctx, source); err != nil && !permanentUsageLimitResumeError(err) {
			return err
		}
	}
	if err := s.SetTurnAutoResume(ctx, source.HandledBySessionID, source.ID, true); err != nil && !permanentUsageLimitResumeError(err) {
		return err
	}
	return nil
}

func (s *Service) giveUpAfter(h *accountHandoff, cause error) (bool, error) {
	if s.now().Sub(h.stepAt) < accountHandoffGiveUp {
		return false, cause
	}
	s.log.Info("account handoff: gave up", "session", h.sessionID, "turn", h.turnID, "error", cause)
	return true, nil
}
