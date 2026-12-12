package store_test

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestAutoSpawnStreaksRoundTripDeleteAndPrune(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	seedProject(t, s, "mer")
	now := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	paused := domain.AutoSpawnStreak{
		ProjectID: "mer", AutomationID: "automation-1", Harness: domain.HarnessClaudeCode, Model: "m", Effort: "high", Kind: domain.KindWorker,
		Settings: `{"a":1}`, ErrorCode: "WORKSPACE_CREATE_FAILED", Message: "The agent could not be started.", Failures: 3,
		FailedAt: now, PausedAt: now,
	}
	counting := paused
	counting.AutomationID, counting.Failures, counting.PausedAt = "", 2, time.Time{}
	for _, streak := range []domain.AutoSpawnStreak{paused, counting} {
		if err := s.SaveAutoSpawnStreak(ctx, streak); err != nil {
			t.Fatal(err)
		}
	}
	// Saving the same configuration again replaces it.
	counting.Failures = 1
	if err := s.SaveAutoSpawnStreak(ctx, counting); err != nil {
		t.Fatal(err)
	}
	got, err := s.ListAutoSpawnStreaks(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := map[domain.AutomationID]domain.AutoSpawnStreak{paused.AutomationID: paused, counting.AutomationID: counting}
	if len(got) != len(want) {
		t.Fatalf("streaks = %+v, want %+v", got, want)
	}
	for _, streak := range got {
		if !reflect.DeepEqual(streak, want[streak.AutomationID]) {
			t.Fatalf("streak = %+v, want %+v", streak, want[streak.AutomationID])
		}
	}

	// Prune keeps both while they are fresh, then drops each when stale.
	if err := s.PruneAutoSpawnStreaks(ctx, now.Add(-time.Second), now.Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.ListAutoSpawnStreaks(ctx); len(got) != 2 {
		t.Fatalf("fresh streaks pruned: %+v", got)
	}
	if err := s.PruneAutoSpawnStreaks(ctx, now.Add(time.Second), now.Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.ListAutoSpawnStreaks(ctx); len(got) != 1 || got[0].AutomationID != paused.AutomationID {
		t.Fatalf("after pruning old unpaused streaks = %+v, want only the pause", got)
	}
	if err := s.DeleteAutoSpawnStreak(ctx, domain.AutoSpawnStreak{ProjectID: "mer", AutomationID: "automation-1", Harness: domain.HarnessClaudeCode, Model: "m", Effort: "high", Kind: domain.KindWorker}); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.ListAutoSpawnStreaks(ctx); len(got) != 0 {
		t.Fatalf("after delete = %+v", got)
	}

	// The pause rule: only pauses that began before pausedBefore go.
	if err := s.SaveAutoSpawnStreak(ctx, paused); err != nil {
		t.Fatal(err)
	}
	if err := s.PruneAutoSpawnStreaks(ctx, now.Add(time.Hour), now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.ListAutoSpawnStreaks(ctx); len(got) != 0 {
		t.Fatalf("old pause kept: %+v", got)
	}
}
