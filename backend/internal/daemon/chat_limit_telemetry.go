package daemon

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

const chatLimitTelemetryBudget = 5 * time.Second

type chatLimitSessions interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
}

type chatLimitReadiness interface {
	CachedReadiness(context.Context) (agentsvc.Readiness, error)
}

type chatLimitAccounts interface {
	HandoffTarget(context.Context, domain.SessionID, domain.AgentHarness, string) (string, error)
}

// chatLimitTelemetry reports usage limits and agent switches as ao.sessions.* events.
type chatLimitTelemetry struct {
	sink      ports.EventSink
	sessions  chatLimitSessions
	grouping  *deliverytelemetry.Recorder
	readiness chatLimitReadiness
	accounts  chatLimitAccounts
	log       *slog.Logger
	now       func() time.Time
}

var _ chatsvc.TelemetryObserver = (*chatLimitTelemetry)(nil)

func (t *chatLimitTelemetry) UsageLimited(id domain.SessionID, fact chatsvc.UsageLimitedFact) {
	go t.report(id, "ao.sessions.usage_limited", ports.TelemetryLevelWarn, func(ctx context.Context, rec domain.SessionRecord, payload map[string]any) {
		payload["harness"] = string(fact.Harness)
		payload["limit_kind"] = fact.Kind
		payload["reset_known"] = fact.ResetsAt != nil
		if fact.ResetsAt != nil {
			payload["reset_in_min"] = max(int64(fact.ResetsAt.Sub(fact.FailedAt).Minutes()), 0)
		}
		if fact.PromptOrigin != "" {
			payload["prompt_origin"] = string(fact.PromptOrigin)
		}
		if model := sessionmanager.TelemetryModel(rec.Metadata.Model); model != "" {
			payload["model"] = model
		}
		if ready, ok := t.otherAgentsReady(ctx, fact.Harness); ok {
			payload["other_agents_ready"] = len(ready)
			payload["other_agents_ready_ids"] = strings.Join(ready, ",")
		}
		if t.accounts != nil {
			if target, err := t.accounts.HandoffTarget(ctx, id, fact.Harness, rec.Metadata.Model); err == nil {
				payload["other_login_ready"] = target != ""
			}
		}
	})
}

func (t *chatLimitTelemetry) UsageLimitResolved(id domain.SessionID, fact chatsvc.UsageLimitResolvedFact) {
	go t.report(id, "ao.sessions.usage_limit_resolved", ports.TelemetryLevelInfo, func(_ context.Context, _ domain.SessionRecord, payload map[string]any) {
		payload["harness"] = string(fact.Harness)
		payload["target_harness"] = string(fact.TargetHarness)
		payload["resolution"] = fact.Resolution
		if !fact.LimitedAt.IsZero() {
			payload["minutes_since_limit"] = max(int64(t.now().Sub(fact.LimitedAt).Minutes()), 0)
		}
	})
}

func (t *chatLimitTelemetry) AgentSwitched(id domain.SessionID, fact chatsvc.AgentSwitchFact) {
	name, level := telemetrymeta.AgentSwitchStartedEvent, ports.TelemetryLevelInfo
	switch fact.Step {
	case chatsvc.AgentSwitchSucceeded:
		name = telemetrymeta.AgentSwitchSucceededEvent
	case chatsvc.AgentSwitchFailed:
		name, level = telemetrymeta.AgentSwitchFailedEvent, ports.TelemetryLevelError
	case chatsvc.AgentSwitchQueued:
		name = telemetrymeta.AgentSwitchQueuedEvent
	}
	go t.report(id, name, level, func(_ context.Context, _ domain.SessionRecord, payload map[string]any) {
		payload["from_harness"] = string(fact.From)
		payload["to_harness"] = string(fact.To)
		payload["trigger"] = "manual"
		if fact.UsageLimit {
			payload["trigger"] = "usage_limit"
		}
		payload["initiated_by"] = fact.InitiatedBy
		payload["mode"] = sessionModeName(fact.Mode)
		payload["with_message"] = fact.WithMessage
		if fact.ErrorCode != "" {
			payload["error_code"] = fact.ErrorCode
		}
		if fact.Step != chatsvc.AgentSwitchStarted {
			payload["duration_ms"] = fact.Duration.Milliseconds()
		}
	})
}

func (t *chatLimitTelemetry) report(id domain.SessionID, name string, level ports.TelemetryLevel, fill func(context.Context, domain.SessionRecord, map[string]any)) {
	ctx, cancel := context.WithTimeout(context.Background(), chatLimitTelemetryBudget)
	defer cancel()
	rec, found, err := t.sessions.GetSession(ctx, id)
	if err != nil || !found {
		t.log.Debug("chat limit telemetry: session unreadable", "session", id, "event", name, "error", err)
		return
	}
	payload := map[string]any{
		"kind": telemetrymeta.SessionKind(rec.Kind, rec.ProjectID),
		"mode": sessionModeName(rec.Mode),
	}
	fill(ctx, rec, payload)
	t.grouping.StampUsageGrouping(ctx, rec, payload)
	projectID, sessionID := rec.ProjectID, rec.ID
	t.sink.Emit(ctx, ports.TelemetryEvent{
		Name:       name,
		Source:     "chat_service",
		OccurredAt: t.now(),
		Level:      level,
		ProjectID:  &projectID,
		SessionID:  &sessionID,
		Payload:    payload,
	})
}

// otherAgentsReady lists the agents, other than the limited one, that are
// installed and not signed out. Unreal Agent is built in, so always present.
func (t *chatLimitTelemetry) otherAgentsReady(ctx context.Context, limited domain.AgentHarness) ([]string, bool) {
	if t.readiness == nil {
		return nil, false
	}
	readiness, err := t.readiness.CachedReadiness(ctx)
	if err != nil {
		return nil, false
	}
	ready := []string{}
	for _, agent := range readiness.Agents {
		if agent.ID == string(limited) || agent.ID == string(domain.HarnessUnreal) ||
			agent.Installation.State != domain.AgentInstallationInstalled ||
			agent.Authentication.State == domain.AgentAuthenticationUnauthorized {
			continue
		}
		ready = append(ready, agent.ID)
	}
	slices.Sort(ready)
	return ready, true
}

func sessionModeName(mode domain.SessionMode) string {
	if domain.NormalizeSessionMode(mode) == domain.SessionModeTUI {
		return "terminal"
	}
	return "chat"
}
