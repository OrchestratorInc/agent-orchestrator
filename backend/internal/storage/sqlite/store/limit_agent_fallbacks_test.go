package store_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestLimitAgentFallbacksKeepTheirOrder(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.GetAppSettings(ctx)
	if err != nil || len(initial.LimitAgentFallbacks) != 0 {
		t.Fatalf("initial = %q, %v; want no fallback agents", initial.LimitAgentFallbacks, err)
	}
	for _, want := range [][]domain.AgentHarness{
		{domain.HarnessCodex, domain.HarnessClaudeCode, domain.HarnessOpenCode},
		{domain.HarnessCodex},
		nil,
	} {
		if err := s.SetLimitAgentFallbacks(ctx, want, time.Now()); err != nil {
			t.Fatal(err)
		}
		got, err := s.GetAppSettings(ctx)
		if err != nil || !slices.Equal(got.LimitAgentFallbacks, want) {
			t.Fatalf("after set %q: %q, %v", want, got.LimitAgentFallbacks, err)
		}
	}
}
