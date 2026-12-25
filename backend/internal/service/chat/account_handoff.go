package chat

import (
	"context"
	"encoding/json"
	"slices"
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
	fallbackAgents func(context.Context) ([]domain.AgentHarness, time.Time)
	accounts       AccountHandoffAccounts
	mover          AccountHandoffMover
}

type accountHandoff struct {
	turnID         string
	conversationID string
	sessionID      domain.SessionID
	agentOnly      bool
	accountPath    bool
	fallbackPasses int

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

// SetLimitAgentFallbacks wires the ordered fallback agents and when the user last changed them.
func (s *Service) SetLimitAgentFallbacks(agents func(context.Context) ([]domain.AgentHarness, time.Time)) {
	s.handoffMu.Lock()
	defer s.handoffMu.Unlock()
	s.handoff.fallbackAgents = agents
}

func (d accountHandoffDeps) fallbacks(ctx context.Context) ([]domain.AgentHarness, time.Time) {
	if d.fallbackAgents == nil {
		return nil, time.Time{}
	}
	return d.fallbackAgents(ctx)
}

func fallbackBeyond(agents []domain.AgentHarness, current domain.AgentHarness) bool {
	return slices.ContainsFunc(agents, func(agent domain.AgentHarness) bool { return agent != current })
}

func refusedBefore(turn domain.ConversationTurn, since time.Time) bool {
	return turn.CompletedAt != nil && turn.CompletedAt.Before(since)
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
	if fallbacks, _ := deps.fallbacks(ctx); deps.enabled(ctx) || len(fallbacks) > 0 {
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
	fallbacks, fallbacksSince := deps.fallbacks(ctx)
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
		if agentOnly && (!fallbackBeyond(fallbacks, record.Harness) || refusedBefore(turn, fallbacksSince)) {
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
		return s.fallBackOrStay(ctx, deps, h, source)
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
		s.log.Info("account handoff: move did not commit", "session", h.sessionID, "turn", h.turnID, "phase", transition.Phase)
		if transition.Phase == domain.SessionInterfaceTransitionFailed {
			h.transitionID, h.stepAt = "", s.now()
			h.agentOnly, h.accountPath = true, true
			return s.selectAccountHandoff(ctx, store, deps, h)
		}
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
	s.log.Info("account handoff: session stays on its account", "session", source.HandledBySessionID, "turn", source.ID, "detail", detail)
	h.agentOnly, h.accountPath = true, true
	return s.fallBackOrStay(ctx, deps, h, source)
}

func (s *Service) fallBackOrStay(ctx context.Context, deps accountHandoffDeps, h *accountHandoff, source domain.ConversationTurn) (bool, error) {
	switched, retry, err := s.switchToFallbackAgent(ctx, deps, h, source)
	if switched {
		return true, nil
	}
	if retry {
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

const (
	fallbackChainWindow         = 12 * time.Hour
	fallbackMaxPasses           = 3
	limitAgentFallbackKeyPrefix = "limit-agent-fallback:"
)

// switchToFallbackAgent hands the refused request to the first fallback agent that takes it, trying the whole list in one pass.
func (s *Service) switchToFallbackAgent(ctx context.Context, deps accountHandoffDeps, h *accountHandoff, source domain.ConversationTurn) (switched, retry bool, err error) {
	agents, since := deps.fallbacks(ctx)
	if len(agents) == 0 {
		return false, false, nil
	}
	record, err := s.requireChatSession(ctx, source.HandledBySessionID)
	if err != nil {
		return false, s.retryAgentFallback(h, err), err
	}
	history, err := s.loadSwitchHistory(ctx, record.ID)
	if err != nil {
		return false, s.retryAgentFallback(h, err), err
	}
	handoff, err := s.resumeHandoff(ctx, history, source.ID)
	if err != nil {
		return false, s.retryAgentFallback(h, err), err
	}
	if handoff.sent {
		return true, false, nil
	}
	chain, err := s.fallbackChain(ctx, history, source.ID)
	if err != nil {
		return false, s.retryAgentFallback(h, err), err
	}
	if chain.pending {
		switched, err = s.switchToAgent(ctx, record, source, record.Harness)
		return switched, err != nil && s.retryAgentFallback(h, err), err
	}
	if refusedBefore(source, since) {
		return false, false, nil
	}
	var lastErr error
	again := false
	for _, target := range agents {
		if domain.SameAgent(target, record.Harness) || chain.limited[target] {
			continue
		}
		switched, err := s.switchToAgent(ctx, record, source, target)
		if switched {
			return true, false, nil
		}
		if err == nil {
			continue
		}
		lastErr = err
		if ctx.Err() != nil || chatCannotSwitchNow(err) {
			return false, s.retryAgentFallback(h, err), err
		}
		again = s.retryAgentFallback(h, err) || again
		s.log.Info("agent fallback: passing over an agent that did not take the chat", "session", record.ID, "turn", source.ID, "agent", target, "error", err)
	}
	if lastErr != nil {
		h.fallbackPasses++
	}
	return false, again && h.fallbackPasses < fallbackMaxPasses, lastErr
}

func (s *Service) switchToAgent(ctx context.Context, record domain.SessionRecord, source domain.ConversationTurn, target domain.AgentHarness) (bool, error) {
	key := limitAgentFallbackKeyPrefix + source.ID
	request := domain.ProviderSwitchRequest{TargetHarness: target, IdempotencyKey: key, ResumeTurnID: source.ID, Automatic: true}
	msg := ports.ChatUserMessage{Text: limitAgentFallbackPrompt, ClientMessageID: key}
	result, err := s.SwitchProviderAndSend(ctx, record.ID, request, msg)
	if err == nil {
		s.log.Info("agent fallback: usage-limited session switched agent", "session", record.ID, "turn", source.ID, "from", record.Harness, "to", target)
		return true, nil
	}
	if !result.Switched {
		return false, err
	}
	history, readErr := s.loadSwitchHistory(ctx, record.ID)
	if readErr != nil {
		return false, err
	}
	// Never sent again: the new agent may already have received it.
	if handoff, readErr := s.resumeHandoff(ctx, history, source.ID); readErr != nil || !handoff.sent {
		return false, err
	}
	s.log.Warn("agent fallback: switched agent but the request failed to send", "session", record.ID, "turn", source.ID, "to", target, "error", err)
	return true, nil
}

// chatCannotSwitchNow separates a problem with the chat itself from one with the agent it was offered to.
func chatCannotSwitchNow(err error) bool {
	if permanentUsageLimitResumeError(err) {
		return true
	}
	var refusal *domain.ProviderSwitchError
	if !errors.As(err, &refusal) {
		return false
	}
	switch refusal.Kind {
	case domain.ProviderSwitchRefusalBusy, domain.ProviderSwitchRefusalPendingInteraction, domain.ProviderSwitchRefusalRecoveryRequired:
		return true
	}
	return false
}

type agentFallbackChain struct {
	pending bool
	limited map[domain.AgentHarness]bool
}

// fallbackChain finds a switch for turnID still owed its message, and the agents this run of fallbacks left at a limit.
func (s *Service) fallbackChain(ctx context.Context, history switchHistory, turnID string) (agentFallbackChain, error) {
	chain := agentFallbackChain{limited: map[domain.AgentHarness]bool{}}
	newest := true
	for _, activity := range slices.Backward(history.activities) {
		var marker providerSwitchActivityDetail
		if json.Unmarshal(activity.Detail, &marker) != nil || (marker.Event != "provider_switch" && marker.Event != "context_reset") {
			continue
		}
		if newest {
			newest = false
			if marker.BranchID == history.conversation.ActiveBranchID && marker.ResumeTurnID == turnID {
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
			chain.limited[domain.OtherOpenCode(marker.SourceHarness)] = true
		}
	}
	return chain, nil
}

// limitResetSince ignores a reset already past at left, or two limited agents could pass a request back and forth.
func limitResetSince(limit *domain.ConversationUsageLimit, left, now time.Time) bool {
	return limit != nil && limit.ResetsAt != nil && limit.ResetsAt.After(left) && !limit.ResetsAt.After(now)
}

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
