package chat_test

import (
	"context"
	"errors"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type accountBinderFunc func(domain.SessionID, domain.AgentHarness, string) error

func (f accountBinderFunc) BindSession(_ context.Context, id domain.SessionID, harness domain.AgentHarness, accountID string) error {
	return f(id, harness, accountID)
}

func TestSetNextAgentAccountNeverRebindsTheRunningAgent(t *testing.T) {
	h := newHarnessForHarness(t, domain.HarnessCodex)
	ctx := context.Background()
	var bound []string
	h.svc.SetAccountBinder(accountBinderFunc(func(id domain.SessionID, harness domain.AgentHarness, accountID string) error {
		bound = append(bound, string(id)+" "+string(harness)+" "+accountID)
		return nil
	}))
	if err := h.svc.SetNextAgentAccount(ctx, testSession, domain.HarnessCodex, "other"); !errors.Is(err, ports.ErrAgentAccountAgentRunning) || len(bound) != 0 {
		t.Fatalf("running agent's account: %v, bound %v", err, bound)
	}
	if err := h.svc.SetNextAgentAccount(ctx, testSession, domain.HarnessClaudeCode, "next"); err != nil {
		t.Fatal(err)
	}
	if want := string(testSession) + " claude-code next"; len(bound) != 1 || bound[0] != want {
		t.Fatalf("bound %v, want %q", bound, want)
	}
}
