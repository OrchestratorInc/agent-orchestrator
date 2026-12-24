package chat

import (
	"context"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/usagelimit"
)

// How a usage-limited prompt got going again.
const (
	LimitResolvedRetried       = "retried"
	LimitResolvedAutoResumed   = "auto_resumed"
	LimitResolvedSwitchedLogin = "switched_login"
	LimitResolvedSwitchedAgent = "switched_agent"
)

// The steps of an agent switch.
const (
	AgentSwitchStarted   = "started"
	AgentSwitchSucceeded = "succeeded"
	AgentSwitchFailed    = "failed"
	AgentSwitchQueued    = "queued"
)

// UsageLimitedFact is a turn the agent's account refused at its usage limit.
type UsageLimitedFact struct {
	Harness      domain.AgentHarness
	Model        string
	Kind         string
	ResetsAt     *time.Time
	FailedAt     time.Time
	PromptOrigin domain.MessageOrigin
}

// UsageLimitResolvedFact is a usage-limited prompt going again.
type UsageLimitResolvedFact struct {
	Harness       domain.AgentHarness
	TargetHarness domain.AgentHarness
	Resolution    string
	LimitedAt     time.Time
}

// AgentSwitchFact is one step of moving a session to another agent.
type AgentSwitchFact struct {
	Step        string
	From        domain.AgentHarness
	To          domain.AgentHarness
	UsageLimit  bool
	InitiatedBy string
	Mode        domain.SessionMode
	WithMessage bool
	ErrorCode   string
	Duration    time.Duration
}

// TelemetryObserver hears the usage limits and agent switches the daemon
// reports. Its methods must not block.
type TelemetryObserver interface {
	UsageLimited(domain.SessionID, UsageLimitedFact)
	UsageLimitResolved(domain.SessionID, UsageLimitResolvedFact)
	AgentSwitched(domain.SessionID, AgentSwitchFact)
}

const maxReportedTurns = 4096

type chatTelemetry struct {
	mu       sync.Mutex
	observer TelemetryObserver
	reported map[string]bool
}

// SetTelemetryObserver late-binds where usage limits and agent switches are reported.
func (s *Service) SetTelemetryObserver(observer TelemetryObserver) {
	s.telemetry.mu.Lock()
	defer s.telemetry.mu.Unlock()
	s.telemetry.observer = observer
}

func (t *chatTelemetry) current() TelemetryObserver {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.observer
}

func (t *chatTelemetry) claim(key string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.reported[key] {
		return false
	}
	if t.reported == nil || len(t.reported) >= maxReportedTurns {
		t.reported = make(map[string]bool)
	}
	t.reported[key] = true
	return true
}

func (t *chatTelemetry) claimResolution(turnID string) bool { return t.claim("resolved:" + turnID) }

// A replayed history settles old turns again.
const freshUsageLimit = 10 * time.Minute

func (c *Controller) reportUsageLimited(ctx context.Context, providerTurnID string) {
	observer := c.telemetry.current()
	if observer == nil || providerTurnID == "" {
		return
	}
	turn, err := c.store.TurnByProviderID(ctx, c.conversation.ID, providerTurnID)
	if err != nil || turn.State != domain.TurnStateFailed || turn.UsageLimit == nil || turn.CompletedAt == nil ||
		c.now().Sub(*turn.CompletedAt) > freshUsageLimit || !c.telemetry.claim("limited:"+turn.ID) {
		return
	}
	fact := UsageLimitedFact{Harness: c.harness, Model: c.Settings().Model, Kind: usagelimit.Kind(turn.ErrorMessage), ResetsAt: turn.UsageLimit.ResetsAt, FailedAt: *turn.CompletedAt}
	if prompt, err := c.store.RetryPrompt(ctx, c.conversation.ID, turn.ID); err == nil {
		fact.PromptOrigin = prompt.Origin
	}
	observer.UsageLimited(c.sessionID, fact)
}

func (c *Controller) reportLimitResolved(source domain.ConversationTurn, resolution string) {
	observer := c.telemetry.current()
	if observer == nil || source.UsageLimit == nil || !c.telemetry.claimResolution(source.ID) {
		return
	}
	fact := UsageLimitResolvedFact{Harness: c.harness, TargetHarness: c.harness, Resolution: resolution}
	if source.CompletedAt != nil {
		fact.LimitedAt = *source.CompletedAt
	}
	observer.UsageLimitResolved(c.sessionID, fact)
}

func (s *Service) limitedTurn(ctx context.Context, id domain.SessionID) (domain.ConversationTurn, bool) {
	store, ok := s.store.(usageLimitStore)
	if !ok {
		return domain.ConversationTurn{}, false
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return domain.ConversationTurn{}, false
	}
	latest, err := store.LatestAutoResumeTurn(ctx, conversation.ID)
	if err != nil || latest.State != domain.TurnStateFailed || latest.UsageLimit == nil || latest.RolledBackAt != nil {
		return domain.ConversationTurn{}, false
	}
	return latest, true
}

type agentSwitchReport struct {
	observer TelemetryObserver
	id       domain.SessionID
	fact     AgentSwitchFact
	limited  domain.ConversationTurn
	started  time.Time
	telem    *chatTelemetry
}

type queuedSwitchKey struct{}

func (s *Service) beginAgentSwitch(ctx context.Context, id domain.SessionID, record domain.SessionRecord, request domain.ProviderSwitchRequest, withMessage bool) *agentSwitchReport {
	observer := s.telemetry.current()
	if observer == nil || record.Harness == request.TargetHarness || !request.TargetHarness.IsKnown() {
		return nil
	}
	report := &agentSwitchReport{observer: observer, id: id, started: time.Now(), telem: &s.telemetry, fact: AgentSwitchFact{
		From: record.Harness, To: request.TargetHarness, InitiatedBy: "user",
		Mode: domain.NormalizeSessionMode(record.Mode), WithMessage: withMessage,
	}}
	switch {
	case request.Automatic:
		report.fact.InitiatedBy = "automatic"
	case ctx.Value(queuedSwitchKey{}) != nil:
		report.fact.InitiatedBy = "queued"
	case caller.From(ctx) != "":
		report.fact.InitiatedBy = "agent"
	}
	report.limited, report.fact.UsageLimit = s.limitedTurn(ctx, id)
	report.emit(AgentSwitchStarted, "")
	return report
}

func (r *agentSwitchReport) finish(err error) {
	if r == nil {
		return
	}
	if errors.Is(err, domain.ErrProviderAlreadyActive) {
		return
	}
	if err != nil {
		r.emit(AgentSwitchFailed, agentSwitchErrorCode(err))
		return
	}
	r.emit(AgentSwitchSucceeded, "")
	if r.fact.UsageLimit && r.telem.claimResolution(r.limited.ID) {
		fact := UsageLimitResolvedFact{Harness: r.fact.From, TargetHarness: r.fact.To, Resolution: LimitResolvedSwitchedAgent}
		if r.limited.CompletedAt != nil {
			fact.LimitedAt = *r.limited.CompletedAt
		}
		r.observer.UsageLimitResolved(r.id, fact)
	}
}

func (r *agentSwitchReport) queued() {
	if r != nil {
		r.emit(AgentSwitchQueued, "")
	}
}

func (r *agentSwitchReport) emit(step, code string) {
	fact := r.fact
	fact.Step, fact.ErrorCode = step, code
	if step != AgentSwitchStarted {
		fact.Duration = time.Since(r.started)
	}
	r.observer.AgentSwitched(r.id, fact)
}

func agentSwitchErrorCode(err error) string {
	var refusal *domain.ProviderSwitchError
	refused := errors.As(err, &refusal) && refusal.Kind != ""
	if refused && refusal.Kind != domain.ProviderSwitchRefusalUnavailable {
		return string(refusal.Kind)
	}
	switch {
	case targetFailureIs(err, ports.ErrAgentBinaryNotFound):
		return "not_installed"
	case targetFailureIs(err, ports.ErrChatAuthRequired), targetFailureIs(err, ports.ErrAgentAuthRequired):
		return "auth_required"
	case targetFailureIs(err, ports.ErrChatDriverUnavailable):
		return "driver_unavailable"
	case targetFailureIs(err, ports.ErrChatDriverIncompatible):
		return "driver_incompatible"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "cancelled"
	case refused:
		return string(refusal.Kind)
	}
	return "error"
}
