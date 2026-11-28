package domain

import (
	"testing"
	"time"
)

func TestConversationRateLimitsMergedIgnoresAReadingThatReportsNothing(t *testing.T) {
	taken := time.Date(2026, 11, 28, 10, 0, 0, 0, time.UTC)
	last := ConversationRateLimits{PrimaryUsedPercent: 90, SecondaryUsedPercent: 20,
		PrimaryResetsInSeconds: 3600, PlanLabel: "five hour", RecordedAt: taken}
	empty := ConversationRateLimits{PrimaryUsedPercent: -1, SecondaryUsedPercent: -1,
		PlanLabel: "five hour", RecordedAt: taken.Add(time.Minute)}
	got := last.Merged(empty)
	if got.PrimaryUsedPercent != 90 || got.SecondaryUsedPercent != 20 || got.PrimaryResetsInSeconds != 3540 {
		t.Fatalf("merged = %#v, want the last reading aged one minute", got)
	}
}

func TestConversationRateLimitsMergedReplacesAReadingOfOtherWindows(t *testing.T) {
	taken := time.Date(2026, 11, 28, 10, 0, 0, 0, time.UTC)
	last := ConversationRateLimits{PrimaryUsedPercent: 90, SecondaryUsedPercent: -1, PlanLabel: "seven day opus", RecordedAt: taken}
	next := ConversationRateLimits{PrimaryUsedPercent: -1, SecondaryUsedPercent: 30, PlanLabel: "five hour", RecordedAt: taken}
	if got := last.Merged(next); got.PrimaryUsedPercent != -1 || got.SecondaryUsedPercent != 30 {
		t.Fatalf("merged = %#v, want only the new reading", got)
	}
}
