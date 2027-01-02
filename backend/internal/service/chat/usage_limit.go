package chat

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ErrUsageLimitAutoResumeInvalid rejects a source that cannot safely resume.
var ErrUsageLimitAutoResumeInvalid = errors.New("usage-limit auto-resume is unavailable")

// ErrUsageLimitResetUnknown refuses scheduling without a known reset deadline.
var ErrUsageLimitResetUnknown = errors.New("the provider did not report a known usage-limit reset time")

const usageLimitAutoResumeBackoff = 30 * time.Second

// How often a turn waiting on a future deadline reads its account for an early reset.
const usageLimitEarlyCheckEvery = 5 * time.Minute

const refusedRequestsBudget = 4 * continuationTextBudget

// Bound provider processes and wakes without making one session block another.
const usageLimitAutoResumeWorkers = 4

type usageLimitStore interface {
	BeginAutoResumeProbe(context.Context, string, int64) (func(), error)
	CancelTurnAutoResume(context.Context, string, string) (bool, error)
	SetTurnAutoResume(context.Context, string, string, *time.Time, bool, string) error
	UpdateArmedTurn(context.Context, string, string, domain.ConversationUsageLimit) (bool, error)
	AutoResumeTurns(context.Context) ([]domain.ConversationTurn, error)
	LatestAutoResumeTurn(context.Context, string) (domain.ConversationTurn, error)
	AppendAutoResumeRetryUserMessage(context.Context, string, domain.SessionID, string, domain.ConversationMessage, string, string, int64, time.Time) (bool, error)
}

type queueHoldStore interface {
	ConversationQueueHold(context.Context, string, time.Time) (domain.ConversationTurn, bool, error)
	ConversationQueueHeld(context.Context, string, time.Time) (bool, error)
	ReleaseConversationQueue(context.Context, string) error
	ReleaseConversationQueueHeldBy(ctx context.Context, conversationID, turnID string) error
	ReleaseConversationQueueAfterTurn(ctx context.Context, conversationID, providerTurnID string) error
	SettleRefusedBatchLead(ctx context.Context, turnID string, followers []string, errMessage string, now time.Time) error
}

func (c *Controller) queueHeld(ctx context.Context) (bool, error) {
	store, ok := c.store.(queueHoldStore)
	if !ok {
		return false, nil
	}
	return store.ConversationQueueHeld(ctx, c.conversation.ID, c.now())
}

// A different model can take new work while the original hold still
// protects waiting messages during a restart and gives a scheduled retry priority.
func (c *Controller) queueHeldForModel(ctx context.Context, model string) (bool, error) {
	store, ok := c.store.(queueHoldStore)
	if !ok {
		return false, nil
	}
	turn, held, err := store.ConversationQueueHold(ctx, c.conversation.ID, c.now())
	return held && blocksModel(turn, model, c.conv), err
}

func blocksModel(held domain.ConversationTurn, model string, provider any) bool {
	// A pending account resume or a refusal before provider acceptance has no dispatch model.
	if held.UsageLimit == nil || held.UsageLimit.AutoResume || held.ProviderTurnID == "" || model == "" || model == held.Model {
		return true
	}
	// Resolve both names. The limited turn can itself have used a full ID
	// that the provider lists only by alias. Preserve the saved picker value.
	ids, canResolve := provider.(ports.ChatModelIDResolver)
	effective := func(id string) string {
		if resolver, ok := provider.(ports.ChatModelVariantResolver); ok {
			if base, split := resolver.ModelVariantBase(id); split {
				id = base
			}
		}
		if canResolve && id != "" {
			return ids.EffectiveModelID(id)
		}
		return id
	}
	next, original := effective(model), effective(held.Model)
	// Without a catalog either literal may itself be the other model's base.
	if !canResolve && (next == held.Model || original == model) {
		return true
	}
	return next == "" || next == original || (original == "" && held.Model != "")
}

type failedTurnQueueHoldStore interface {
	ConversationQueueHeldByFailedTurn(context.Context, string) (bool, error)
}

// A failed turn can leave messages waiting without a stored usage-limit hold,
// including queues from older daemons. Match the desktop picker (#9794).
func queueHeldByFailedTurn(ctx context.Context, store any, conversationID string) (bool, error) {
	holds, ok := store.(failedTurnQueueHoldStore)
	if !ok {
		return false, nil
	}
	return holds.ConversationQueueHeldByFailedTurn(ctx, conversationID)
}

func releaseHeldQueue(ctx context.Context, store Store, conversationID string) error {
	holds, ok := store.(queueHoldStore)
	if !ok {
		return nil
	}
	return holds.ReleaseConversationQueue(ctx, conversationID)
}

type usageLimitAccountReader interface {
	SessionLimits(context.Context, domain.SessionID, domain.AgentHarness, bool) (string, domain.AgentAccountLimits, error)
}

type usageLimitResetStore interface {
	SetTurnUsageLimitReset(context.Context, string, string, time.Time) (bool, error)
}

// SetUsageLimitAccounts shares the account service's provider readings with recovery.
func (s *Service) SetUsageLimitAccounts(accounts usageLimitAccountReader) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.usageLimitAccounts = accounts
}

// SetTurnAutoResume arms one failed prompt, rather than a session-wide
// policy. Cancellation needs no live controller and remains available while busy.
func (s *Service) SetTurnAutoResume(ctx context.Context, id domain.SessionID, turnID string, enabled bool) error {
	store, ok := s.store.(usageLimitStore)
	if !ok {
		return ErrUsageLimitAutoResumeInvalid
	}
	record, found, err := s.sessions.GetSession(ctx, id)
	if err != nil {
		return err
	} else if !found {
		return ports.ErrSessionNotFound
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if errors.Is(err, domain.ErrNoConversation) {
		return domain.ErrNoConversationTurn
	}
	if err != nil {
		return err
	}
	source, err := s.store.TurnByID(ctx, turnID)
	if err != nil {
		return err
	}
	if source.ConversationID != conversation.ID {
		return domain.ErrNoConversationTurn
	}
	if !enabled {
		cancelled, err := store.CancelTurnAutoResume(ctx, conversation.ID, turnID)
		if err == nil {
			s.autoResumeMu.Lock()
			delete(s.autoResumeRetry, turnID)
			s.autoResumeMu.Unlock()
			// Nothing is running to drain these messages on completion.
			if cancelled {
				if _, err := s.store.NextQueuedTurn(ctx, conversation.ID); errors.Is(err, domain.ErrNoQueuedTurn) {
					return nil
				}
				// Keep the registry stable until the wake is on the source
				// or its replacement. A failed switch can restore either one.
				s.mu.RLock()
				if c := s.controllers[id]; c != nil && c.conversation.ID == conversation.ID {
					c.triggerDrain()
				}
				s.mu.RUnlock()
			}
		}
		return err
	}
	if err := validateUsageLimitSession(record); err != nil {
		return err
	}
	if err := validateUsageLimitSource(ctx, s.store, store, source, id); err != nil {
		return err
	}
	// Keep the controller stable and serialize consent with both direct sends
	// and queue drains. Never wait for provider I/O to finish to arm a retry.
	gate := s.controllerGate(domain.SessionConversationOwner(id))
	if !gate.tryLock() {
		return ErrControllerHandoff
	}
	defer gate.unlock()
	if c, err := s.Controller(id); err == nil {
		if c.sendMu.TryLock() {
			defer c.sendMu.Unlock()
		} else {
			// A retry of this source rechecks the consent version in its insert transaction.
			c.retryConsentMu.Lock()
			defer c.retryConsentMu.Unlock()
			if c.autoResumeSource != turnID {
				return ErrTurnRunning
			}
		}
	}
	err = store.SetTurnAutoResume(ctx, conversation.ID, turnID, source.UsageLimit.ResetsAt, true, "")
	if err == nil {
		s.autoResumeMu.Lock()
		delete(s.autoResumeRetry, turnID)
		s.noteAutoResumeArmedLocked()
		s.autoResumeMu.Unlock()
	}
	return err
}

// noteAutoResumeArmedLocked records that a turn was armed: the resume loop is
// no longer idle, a scan already running cannot mark it idle when it ends, and
// the loop is woken to scan at once. The caller holds autoResumeMu.
func (s *Service) noteAutoResumeArmedLocked() {
	s.autoResumeIdle = false
	s.autoResumeArms++
	if s.autoResumeWake != nil {
		select {
		case s.autoResumeWake <- struct{}{}:
		default:
		}
	}
}

// AutoResumeArmed signals, coalesced, that a turn was armed for auto-resume,
// so a resume loop waiting out an idle interval scans again at once.
func (s *Service) AutoResumeArmed() <-chan struct{} {
	s.autoResumeMu.Lock()
	defer s.autoResumeMu.Unlock()
	if s.autoResumeWake == nil {
		s.autoResumeWake = make(chan struct{}, 1)
	}
	return s.autoResumeWake
}

// AutoResumeIdle reports whether the last scan found no armed turn and none is
// being resumed. Only SetTurnAutoResume arms a first turn, and it wakes the loop,
// so an idle loop can scan rarely without missing a deadline.
func (s *Service) AutoResumeIdle() bool {
	s.autoResumeMu.Lock()
	defer s.autoResumeMu.Unlock()
	return s.autoResumeIdle && len(s.autoResumeInFlight) == 0
}

func validateUsageLimitSession(record domain.SessionRecord) error {
	if domain.NormalizeSessionMode(record.Mode) != domain.SessionModeChat {
		return ErrNotChatMode
	}
	if record.IsTerminated || record.ProvisionState.WithDefault() != domain.SessionProvisionReady {
		return errors.Errorf("%w: this session is no longer ready", ErrUsageLimitAutoResumeInvalid)
	}
	if record.Activity.State == domain.ActivityBlocked || record.Activity.State == domain.ActivityWaitingInput {
		return errors.Errorf("%w: the agent needs input", ErrUsageLimitAutoResumeInvalid)
	}
	return nil
}

type usageLimitRetry struct {
	at         time.Time
	armVersion int64
}

// A timeout after an identity conflict cannot make the old deadline trustworthy.
func (s *Service) autoResumeLimits(ctx context.Context, store usageLimitStore, source *domain.ConversationTurn, harness domain.AgentHarness, timeout time.Duration) (*domain.AgentAccountLimits, error) {
	s.mu.RLock()
	accounts := s.usageLimitAccounts
	s.mu.RUnlock()
	pending := source.UsageLimit.RequiresVerification
	if accounts == nil {
		if pending {
			return nil, ports.ErrAgentAccountLimitsUnverified
		}
		return nil, nil
	}
	readCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if harness == domain.HarnessAgy {
		finish, err := store.BeginAutoResumeProbe(readCtx, source.ID, source.UsageLimit.ArmVersion)
		if err != nil {
			return nil, err
		}
		defer finish()
	}
	_, limits, err := accounts.SessionLimits(readCtx, source.HandledBySessionID, harness, true)
	conflict := errors.Is(err, ports.ErrAgentAccountLimitsUnverified)
	if (conflict && !pending) || (err == nil && pending) {
		next := *source.UsageLimit
		next.RequiresVerification = conflict
		next.ResetsAt = nil
		updated, writeErr := store.UpdateArmedTurn(ctx, source.ConversationID, source.ID, next)
		if writeErr != nil {
			return nil, writeErr
		}
		if !updated {
			return nil, domain.ErrConversationAutoResumeNotDue
		}
		source.UsageLimit.RequiresVerification = conflict
	}
	if err == nil {
		return &limits, nil
	}
	if errors.Is(err, ports.ErrAgentAccountChanged) || pending {
		return nil, err
	}
	s.log.Debug("usage-limit account refresh unavailable; keeping turn reset", "session", source.HandledBySessionID, "error", err)
	return nil, nil
}

// resetEarly moves a future deadline to now when a fresh account reading shows
// every window below 100%, as after a provider-side reset. A failed read keeps the deadline.
func (s *Service) resetEarly(ctx context.Context, store usageLimitStore, source *domain.ConversationTurn, harness domain.AgentHarness) (bool, error) {
	limits, err := s.autoResumeLimits(ctx, store, source, harness, 10*time.Second)
	if err != nil || limits == nil {
		return false, err
	}
	if len(limits.Windows) == 0 || limits.Incomplete {
		return false, nil
	}
	if provider, ok := domain.AgentAccountProviderFor(harness); ok && provider == domain.AgentAccountProviderAgy {
		model, ok := s.sessionModel(ctx, source.HandledBySessionID)
		if !ok {
			return false, nil
		}
		if room, ok := limits.HandoffHeadroom(provider, model); !ok || room <= 0 {
			return false, nil
		}
	} else {
		for _, w := range limits.Windows {
			if w.UsedPercent >= 100 {
				return false, nil
			}
		}
	}
	now := s.now()
	next := *source.UsageLimit
	next.ResetsAt = &now
	moved, err := store.UpdateArmedTurn(ctx, source.ConversationID, source.ID, next)
	if moved {
		source.UsageLimit.ResetsAt = &now
	}
	return moved, err
}

// A fresh reading can extend a known deadline, never create consent.
func (s *Service) postponeUsageLimit(ctx context.Context, store usageLimitStore, source *domain.ConversationTurn, harness domain.AgentHarness) (bool, error) {
	limits, err := s.autoResumeLimits(ctx, store, source, harness, 2*time.Second)
	if err != nil || limits == nil {
		return false, err
	}
	now := s.now()
	reset := limits.AutoResumeResetsAt
	if provider, ok := domain.AgentAccountProviderFor(harness); ok {
		model, ok := s.sessionModel(ctx, source.HandledBySessionID)
		if !ok {
			return false, nil
		}
		reset = usageLimitResetAt(*limits, provider, model, now)
	}
	if reset == nil || !reset.After(now) || !reset.After(*source.UsageLimit.ResetsAt) {
		return false, nil
	}
	// A retry or account move may consume consent during the probe. A zero-row
	// update leaves it consumed and ends this attempt without dispatching.
	next := *source.UsageLimit
	next.ResetsAt = reset
	moved, err := store.UpdateArmedTurn(ctx, source.ConversationID, source.ID, next)
	if moved {
		source.UsageLimit.ResetsAt = reset
	}
	return err == nil, err
}

func (s *Service) sessionModel(ctx context.Context, id domain.SessionID) (string, bool) {
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return "", false
	}
	return conversation.Settings.Model, true
}

func usageLimitResetAt(limits domain.AgentAccountLimits, provider domain.AgentAccountProvider, model string, now time.Time) *time.Time {
	if provider == domain.AgentAccountProviderAgy {
		if model != "" && len(limits.Windows) > 0 {
			return limits.AutoResumeResetFor(provider, model, now)
		}
		if limits.AutoResumeResetsAt != nil {
			return limits.AutoResumeResetsAt
		}
		return limits.AutoResumeResetFor(provider, model, now)
	}
	return limits.AutoResumeResetsAt
}

func (s *Service) resolveTurnUsageLimitReset(ctx context.Context, source domain.ConversationTurn, expectedAccount string) error {
	s.mu.RLock()
	accounts := s.usageLimitAccounts
	s.mu.RUnlock()
	if accounts == nil {
		return nil
	}
	record, found, err := s.sessions.GetSession(ctx, source.HandledBySessionID)
	if err != nil {
		return err
	}
	if !found {
		return nil
	}
	provider, ok := domain.AgentAccountProviderFor(record.Harness)
	if !ok {
		return nil
	}
	readCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	account, limits, err := accounts.SessionLimits(readCtx, source.HandledBySessionID, record.Harness, true)
	cancel()
	if expectedAccount != "" && account != expectedAccount && (err == nil || account != "") {
		return ports.ErrAgentAccountChanged
	}
	if err != nil {
		return err
	}
	conversation, err := s.store.ConversationForSession(ctx, source.HandledBySessionID)
	if err != nil {
		return err
	}
	now := s.now()
	reset := usageLimitResetAt(limits, provider, conversation.Settings.Model, now)
	if reset == nil || !reset.After(now) {
		return nil
	}
	if resetStore, ok := s.store.(usageLimitResetStore); ok {
		if _, err := resetStore.SetTurnUsageLimitReset(ctx, source.ConversationID, source.ID, *reset); err != nil {
			return err
		}
	}
	return nil
}

// recordLiveUsageLimitReset asks the running agent, which answers sooner than the account read beside it.
func (c *Controller) recordLiveUsageLimitReset(ctx context.Context, providerTurnID string) {
	reporter, reports := c.conv.(ports.ChatUsageReporter)
	store, stores := c.store.(interface {
		usageLimitResetStore
		TurnByProviderID(context.Context, string, string) (domain.ConversationTurn, error)
	})
	if !reports || !stores || providerTurnID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, rateLimitReadTimeout)
	defer cancel()
	limits, err := reporter.ReadRateLimits(ctx)
	if err != nil || limits.CodexCapacity == nil || limits.CodexCapacity.AutoResumeResetsAt == nil {
		return
	}
	turn, err := store.TurnByProviderID(ctx, c.conversation.ID, providerTurnID)
	if err != nil || turn.UsageLimit == nil {
		return
	}
	if _, err := store.SetTurnUsageLimitReset(ctx, turn.ConversationID, turn.ID, *limits.CodexCapacity.AutoResumeResetsAt); err != nil {
		c.log.Debug("live usage-limit reset not recorded", "session", c.sessionID, "error", err)
	}
}

func (s *Service) backfillUsageLimitReset(ctx context.Context, conversationID, providerTurnID string) {
	if providerTurnID == "" {
		return
	}
	s.mu.RLock()
	hasAccounts := s.usageLimitAccounts != nil
	s.mu.RUnlock()
	if !hasAccounts {
		return
	}
	reader, ok := s.store.(interface {
		TurnByProviderID(context.Context, string, string) (domain.ConversationTurn, error)
	})
	if !ok {
		return
	}
	// The scheduling control needs a deadline even when handoff is disabled.
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	for attempt := 0; ctx.Err() == nil; attempt++ {
		turn, err := reader.TurnByProviderID(ctx, conversationID, providerTurnID)
		if err != nil || turn.State != domain.TurnStateFailed || turn.RolledBackAt != nil || turn.UsageLimit == nil || turn.UsageLimit.ResetsAt != nil {
			return
		}
		err = s.resolveTurnUsageLimitReset(ctx, turn, "")
		if !errors.Is(err, ports.ErrAgentAccountLimitsUnverified) && (attempt == 0 || !errors.Is(err, context.DeadlineExceeded)) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(usageLimitAutoResumeBackoff):
		}
	}
}

func validateUsageLimitSource(ctx context.Context, turns Store, store usageLimitStore, source domain.ConversationTurn, sessionID domain.SessionID) error {
	if source.State != domain.TurnStateFailed || source.RolledBackAt != nil || source.UsageLimit == nil || source.HandledBySessionID != sessionID {
		return errors.Errorf("%w: this turn is not an actionable usage-limit failure", ErrUsageLimitAutoResumeInvalid)
	}
	if source.UsageLimit.ResetsAt == nil {
		return ErrUsageLimitResetUnknown
	}
	return validateUsageLimitRetry(ctx, turns, store, source)
}

func validateUsageLimitRetry(ctx context.Context, turns Store, store usageLimitStore, source domain.ConversationTurn) error {
	prompt, err := turns.RetryPrompt(ctx, source.ConversationID, source.ID)
	if err != nil {
		return err
	}
	if !prompt.ActiveLineage {
		return ErrRetryStaleBranch
	}
	if prompt.Origin != domain.MessageOriginHuman && prompt.Origin != domain.MessageOriginAutomation {
		return ErrTurnNotRetryable
	}
	if source.ProviderTurnID == "" {
		return ErrRetryDeliveryUncertain
	}
	if _, retried, err := turns.RetryTurnIDForSource(ctx, source.ConversationID, source.ID); err != nil {
		return err
	} else if retried {
		return errors.Errorf("%w: this turn already has a retry", ErrUsageLimitAutoResumeInvalid)
	}
	latest, err := store.LatestAutoResumeTurn(ctx, source.ConversationID)
	if err != nil {
		return err
	}
	if latest.ID != source.ID {
		if prompt.Origin == domain.MessageOriginAutomation && latest.State == domain.TurnStateRunning {
			return ErrTurnRunning
		}
		return errors.Errorf("%w: a newer turn superseded this prompt", ErrUsageLimitAutoResumeInvalid)
	}
	return nil
}

// retryUsageLimitTurn uses RetryTurn's durable idempotency and provider dispatch,
// and rechecks intent and lineage under the same lock as sends and queue drains.
func (c *Controller) retryUsageLimitTurn(ctx context.Context, turnID string, armVersion int64) (domain.ConversationTurn, error) {
	if !c.sendMu.TryLock() {
		return domain.ConversationTurn{}, ErrTurnRunning
	}
	defer c.sendMu.Unlock()
	store, ok := c.store.(usageLimitStore)
	if !ok {
		return domain.ConversationTurn{}, ErrUsageLimitAutoResumeInvalid
	}
	source, err := c.store.TurnByID(ctx, turnID)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	if source.ConversationID != c.conversation.ID || source.UsageLimit == nil || !source.UsageLimit.AutoResume {
		return domain.ConversationTurn{}, ErrUsageLimitAutoResumeInvalid
	}
	if err := validateUsageLimitSource(ctx, c.store, store, source, c.sessionID); err != nil {
		return domain.ConversationTurn{}, err
	}
	if source.UsageLimit.ArmVersion != armVersion || source.UsageLimit.RequiresVerification || source.UsageLimit.ResetsAt.After(c.now()) {
		return domain.ConversationTurn{}, domain.ErrConversationAutoResumeNotDue
	}
	c.retryConsentMu.Lock()
	c.autoResumeSource = turnID
	c.retryConsentMu.Unlock()
	defer func() {
		c.retryConsentMu.Lock()
		c.autoResumeSource = ""
		c.retryConsentMu.Unlock()
	}()
	return c.retryTurnLocked(ctx, turnID, &armVersion, LimitResolvedAutoResumed)
}

func (c *Controller) usageLimitEventContinuation(ctx context.Context, source domain.ConversationTurn) (domain.RetryPrompt, error) {
	store, ok := c.store.(usageLimitStore)
	if !ok || c.reviewID != "" {
		return domain.RetryPrompt{}, errors.Errorf("%w: %s", ErrTurnNotRetryable, source.ID)
	}
	latest, err := store.LatestAutoResumeTurn(ctx, c.conversation.ID)
	if err != nil {
		return domain.RetryPrompt{}, err
	}
	if latest.ID != source.ID {
		return domain.RetryPrompt{}, errors.Errorf("%w: a newer turn superseded %s", ErrTurnNotRetryable, source.ID)
	}
	if c.continuationReader == nil {
		return domain.RetryPrompt{}, errors.New("prepare continuation: history reader is unavailable")
	}
	rows, err := c.continuationReader.LoadConversationSnapshot(ctx, c.conversation.ID)
	if err != nil {
		return domain.RetryPrompt{}, errors.Errorf("read limited conversation: %w", err)
	}
	var requests, seen []string
	var blocks []ports.ChatContent
	var startID string
	size := 0
	for _, turn := range slices.Backward(rows.Turns) {
		if turn.State == domain.TurnStateQueued || !continuationRelevantTurn(turn) {
			continue
		}
		if turn.State != domain.TurnStateFailed || turn.UsageLimit == nil || (!turn.HasEventPrompt && !turn.HasHumanPrompt) {
			break
		}
		refused, err := c.store.RetryPrompt(ctx, c.conversation.ID, turn.ID)
		if err != nil {
			return domain.RetryPrompt{}, errors.Errorf("read refused event %s: %w", turn.ID, err)
		}
		if refused.Continuation && refused.Origin == domain.MessageOriginAutomation {
			continue
		}
		request := cmp.Or(refused.ProviderInputText, refused.Text)
		key := request + "\x00" + refused.DeliveryContentJSON
		if slices.Contains(seen, key) {
			continue
		}
		seen = append(seen, key)
		size += len(request)
		if len(requests) > 0 && size > refusedRequestsBudget {
			break
		}
		startID = turn.ID
		requests = append(requests, request)
		if refused.DeliveryContentJSON != "" {
			var content []ports.ChatContent
			if err := json.Unmarshal([]byte(refused.DeliveryContentJSON), &content); err != nil {
				return domain.RetryPrompt{}, errors.Errorf("%w: attachments are not valid JSON", ErrRetryContentInvalid)
			}
			content = slices.DeleteFunc(content, func(block ports.ChatContent) bool { return block.Internal && block.Type == "text" })
			blocks = append(content, blocks...)
		}
	}
	if len(requests) == 0 {
		return domain.RetryPrompt{}, ErrContinuationUnavailable
	}
	slices.Reverse(requests)
	reminder := continuationContext(rows, source.ID, startID, strings.Join(requests, "\n\n"))
	if reminder == "" {
		return domain.RetryPrompt{}, ErrContinuationUnavailable
	}
	content, err := json.Marshal(append(blocks, ports.ChatContent{Type: "text", Text: reminder, Internal: true}))
	if err != nil {
		return domain.RetryPrompt{}, errors.Errorf("encode continuation: %w", err)
	}
	return domain.RetryPrompt{
		Text: continuationPrompt, Continuation: true, Origin: domain.MessageOriginAutomation,
		DeliveryContentJSON: string(content), ActiveLineage: true,
	}, nil
}

func permanentUsageLimitResumeError(err error) bool {
	if errors.Is(err, ports.ErrAgentAccountLimitsUnverified) {
		return false
	}
	return errors.Is(err, ErrUsageLimitAutoResumeInvalid) ||
		errors.Is(err, ErrUsageLimitResetUnknown) ||
		errors.Is(err, ports.ErrSessionNotFound) ||
		errors.Is(err, ErrNotChatMode) ||
		errors.Is(err, domain.ErrNoConversation) ||
		errors.Is(err, domain.ErrNoConversationTurn) ||
		errors.Is(err, domain.ErrConversationRebound) ||
		errors.Is(err, ErrTurnNotRetryable) ||
		errors.Is(err, ErrRetryStaleBranch) ||
		errors.Is(err, ErrRetryDeliveryUncertain) ||
		errors.Is(err, ErrRetryContentInvalid) ||
		errors.Is(err, ErrRetryUnsupported) ||
		errors.Is(err, ErrContinuationUnavailable) ||
		errors.Is(err, ports.ErrAgentAccountChanged) ||
		errors.Is(err, ports.ErrChatAuthRequired)
}

// ResumeUsageLimitedTurns preserves consent through temporary failures. Only a
// permanent refusal or the transaction recording a retry consumes it.
func (s *Service) ResumeUsageLimitedTurns(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	store, ok := s.store.(usageLimitStore)
	if !ok {
		return nil
	}
	s.mu.RLock()
	checkEarly := s.usageLimitAccounts != nil
	s.mu.RUnlock()
	s.autoResumeMu.Lock()
	if s.autoResumeScanning || len(s.autoResumeInFlight) >= usageLimitAutoResumeWorkers {
		s.autoResumeMu.Unlock()
		return nil
	}
	s.autoResumeScanning = true
	armsAtStart := s.autoResumeArms
	s.autoResumeMu.Unlock()
	sources, err := store.AutoResumeTurns(ctx)
	armed := make(map[string]bool, len(sources))
	for _, source := range sources {
		armed[source.ID] = true
	}
	s.autoResumeMu.Lock()
	s.autoResumeScanning = false
	if err != nil || ctx.Err() != nil {
		s.autoResumeMu.Unlock()
		return errors.Join(err, ctx.Err())
	}
	// A turn armed while this scan ran may be missing from sources; only a
	// scan that started after the last arm can call the loop idle.
	s.autoResumeIdle = len(sources) == 0 && s.autoResumeArms == armsAtStart
	for id := range s.autoResumeRetry {
		if !armed[id] {
			delete(s.autoResumeRetry, id)
		}
	}
	var claimed []domain.ConversationTurn
	for _, candidate := range sources {
		if len(s.autoResumeInFlight) >= usageLimitAutoResumeWorkers {
			break
		}
		retry := s.autoResumeRetry[candidate.ID]
		if s.autoResumeInFlight[candidate.ID] || (candidate.UsageLimit != nil && retry.armVersion == candidate.UsageLimit.ArmVersion && retry.at.After(s.now())) {
			continue
		}
		// Before the deadline, only an account reading can make a turn due.
		if !checkEarly && candidate.UsageLimit != nil && candidate.UsageLimit.ResetsAt != nil && candidate.UsageLimit.ResetsAt.After(s.now()) {
			continue
		}
		if s.autoResumeInFlight == nil {
			s.autoResumeInFlight = make(map[string]bool)
		}
		s.autoResumeInFlight[candidate.ID] = true
		claimed = append(claimed, candidate)
	}
	s.autoResumeMu.Unlock()

	failures := make(chan error, len(claimed))
	var workers sync.WaitGroup
	for _, candidate := range claimed {
		workers.Go(func() {
			defer func() {
				s.autoResumeMu.Lock()
				delete(s.autoResumeInFlight, candidate.ID)
				s.autoResumeMu.Unlock()
			}()
			if err := s.resumeUsageLimitedTurn(ctx, store, candidate); err != nil {
				failures <- err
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

func (s *Service) resumeUsageLimitedTurn(ctx context.Context, store usageLimitStore, candidate domain.ConversationTurn) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	// A cancellation or manual retry can consume intent after the scan.
	if candidate.UsageLimit == nil {
		return ErrUsageLimitAutoResumeInvalid
	}
	armVersion := candidate.UsageLimit.ArmVersion
	source, err := s.store.TurnByID(ctx, candidate.ID)
	var record domain.SessionRecord
	var early bool
	if err == nil {
		if source.UsageLimit != nil && (!source.UsageLimit.AutoResume || source.UsageLimit.ArmVersion != armVersion) {
			return nil
		}
		record, err = s.requireChatSession(ctx, source.HandledBySessionID)
	}
	if err == nil && source.UsageLimit != nil && source.UsageLimit.ResetsAt != nil && source.UsageLimit.ResetsAt.After(s.now()) {
		if early, err = s.resetEarly(ctx, store, &source, record.Harness); err == nil && !early {
			err = domain.ErrConversationAutoResumeNotDue
		}
	}
	if err == nil {
		err = validateUsageLimitSession(record)
	}
	if err == nil {
		err = validateUsageLimitSource(ctx, s.store, store, source, source.HandledBySessionID)
	}
	// An early reset was just confirmed by a fresh reading.
	if err == nil && !early {
		var postponed bool
		if postponed, err = s.postponeUsageLimit(ctx, store, &source, record.Harness); postponed {
			err = domain.ErrConversationAutoResumeNotDue
		}
	}
	if err == nil {
		// Hibernation recovery already permits a 60-second native wake.
		attemptCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
		_, err = s.retryTurn(attemptCtx, source.HandledBySessionID, source.ID, &armVersion)
		cancel()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// A future deadline is read again after usageLimitEarlyCheckEvery, or when it arrives.
	notDue := errors.Is(err, domain.ErrConversationAutoResumeNotDue)
	if notDue {
		err = nil
	} else if permanentUsageLimitResumeError(err) {
		_, err = store.UpdateArmedTurn(ctx, candidate.ConversationID, candidate.ID, domain.ConversationUsageLimit{
			ArmVersion: armVersion, ResumeError: "Auto-resume stopped: " + err.Error(),
		})
	}
	s.autoResumeMu.Lock()
	defer s.autoResumeMu.Unlock()
	if err == nil && !notDue {
		delete(s.autoResumeRetry, candidate.ID)
	} else {
		if s.autoResumeRetry == nil {
			s.autoResumeRetry = make(map[string]usageLimitRetry)
		}
		retryAt := s.now().Add(usageLimitAutoResumeBackoff)
		if notDue {
			retryAt = s.now().Add(usageLimitEarlyCheckEvery)
			if source.UsageLimit != nil && source.UsageLimit.ResetsAt != nil && source.UsageLimit.ResetsAt.Before(retryAt) {
				retryAt = *source.UsageLimit.ResetsAt
			}
		}
		s.autoResumeRetry[candidate.ID] = usageLimitRetry{
			at:         retryAt,
			armVersion: armVersion,
		}
	}
	return err
}
