package store_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestLimitAgentFallbacksKeepTheirOrderAndChangeTime(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	initial, err := s.GetAppSettings(ctx)
	if err != nil || len(initial.LimitAgentFallbacks) != 0 || !initial.LimitFallbacksChangedAt.IsZero() {
		t.Fatalf("initial = %q, %v; want no fallback agents", initial.LimitAgentFallbacks, err)
	}
	changed := time.Now()
	for _, want := range [][]domain.AgentHarness{
		{domain.HarnessCodex, domain.HarnessClaudeCode, domain.HarnessOpenCode},
		{domain.HarnessCodex},
		nil,
	} {
		changed = changed.Add(time.Second)
		if err := s.SetLimitAgentFallbacks(ctx, want, changed); err != nil {
			t.Fatal(err)
		}
		if err := s.SetAccountHandoff(ctx, true, changed.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
		got, err := s.GetAppSettings(ctx)
		if err != nil || !slices.Equal(got.LimitAgentFallbacks, want) {
			t.Fatalf("after set %q: %q, %v", want, got.LimitAgentFallbacks, err)
		}
		if !got.LimitFallbacksChangedAt.Equal(changed) {
			t.Fatalf("changed at %v, want %v", got.LimitFallbacksChangedAt, changed)
		}
	}
}
