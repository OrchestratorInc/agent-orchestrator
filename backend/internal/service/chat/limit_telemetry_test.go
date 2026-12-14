package chat_test

import (
	"context"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

type recordedTelemetry struct {
	mu       sync.Mutex
	limited  []chatsvc.UsageLimitedFact
	resolved []chatsvc.UsageLimitResolvedFact
	switches []chatsvc.AgentSwitchFact
}

func (r *recordedTelemetry) UsageLimited(_ domain.SessionID, fact chatsvc.UsageLimitedFact) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.limited = append(r.limited, fact)
}

func (r *recordedTelemetry) UsageLimitResolved(_ domain.SessionID, fact chatsvc.UsageLimitResolvedFact) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.resolved = append(r.resolved, fact)
}

func (r *recordedTelemetry) AgentSwitched(_ domain.SessionID, fact chatsvc.AgentSwitchFact) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.switches = append(r.switches, fact)
}

func TestUsageLimitAndTheSwitchItLeadsToAreReported(t *testing.T) {
	h, _, _ := newEditHarness(t, false)
	ctx := context.Background()
	recorded := &recordedTelemetry{}
	h.svc.SetTelemetryObserver(recorded)
	limitAutomatedTurnWithMessageQueued(t, h)

	if err := h.svc.SwitchProvider(ctx, testSession, domain.ProviderSwitchRequest{
		TargetHarness: domain.HarnessClaudeCode, IdempotencyKey: "limit-telemetry",
	}); err != nil {
		t.Fatalf("switch after a limit = %v", err)
	}

	recorded.mu.Lock()
	defer recorded.mu.Unlock()
	if len(recorded.limited) != 1 {
		t.Fatalf("usage limits reported = %+v, want one", recorded.limited)
	}
	limit := recorded.limited[0]
	if limit.Harness != domain.HarnessCodex || limit.PromptOrigin != domain.MessageOriginAutomation || limit.ResetsAt == nil {
		t.Fatalf("usage limit = %+v, want Codex refusing an automated prompt with a known reset", limit)
	}
	if len(recorded.switches) != 2 || recorded.switches[0].Step != chatsvc.AgentSwitchStarted || recorded.switches[1].Step != chatsvc.AgentSwitchSucceeded {
		t.Fatalf("switch steps = %+v, want started then succeeded", recorded.switches)
	}
	done := recorded.switches[1]
	if done.From != domain.HarnessCodex || done.To != domain.HarnessClaudeCode || !done.UsageLimit || done.InitiatedBy != "user" {
		t.Fatalf("switch = %+v, want a user's Codex to Claude switch after a limit", done)
	}
	if len(recorded.resolved) != 1 || recorded.resolved[0].Resolution != chatsvc.LimitResolvedSwitchedAgent ||
		recorded.resolved[0].TargetHarness != domain.HarnessClaudeCode || recorded.resolved[0].LimitedAt.IsZero() {
		t.Fatalf("resolutions = %+v, want one switch to Claude", recorded.resolved)
	}
}
