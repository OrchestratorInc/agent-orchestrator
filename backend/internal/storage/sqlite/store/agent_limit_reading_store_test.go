package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestAgentLimitReadingsRoundTripAndExpire(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	t0 := time.Date(2026, 10, 14, 9, 0, 0, 0, time.UTC)
	resets := t0.Add(3 * time.Hour)
	reading := func(at time.Time, used float64) domain.AgentLimitReading {
		return domain.AgentLimitReading{
			AccountID: "device-claude", Provider: domain.AgentAccountProviderClaude, Email: "a@example.com", OrgID: "org-a", Plan: "max",
			WindowID: "five_hour", Label: "Session (5h)", DurationMinutes: 300, UsedPercent: used, ResetsAt: &resets, ReadAt: at,
		}
	}
	mustNoError(t, s.RecordAgentLimitReadings(ctx, []domain.AgentLimitReading{reading(t0, 12)}))
	mustNoError(t, s.RecordAgentLimitReadings(ctx, []domain.AgentLimitReading{reading(t0, 12)}))
	mustNoError(t, s.RecordAgentLimitReadings(ctx, []domain.AgentLimitReading{{
		AccountID: "device-codex", Provider: domain.AgentAccountProviderCodex, WindowID: "codex:Weekly", UsedPercent: 40, ReadAt: t0.Add(time.Minute),
	}}))
	mustNoError(t, s.RecordAgentLimitReadings(ctx, []domain.AgentLimitReading{{
		AccountID: "device-agy", Provider: domain.AgentAccountProviderAgy, WindowID: "gemini-5h", Label: "Gemini · Session (5h)",
		DurationMinutes: 300, UsedPercent: 15, ResetsAt: &resets, ReadAt: t0.Add(2 * time.Minute),
	}}))
	mustNoError(t, s.RecordAgentLimitReadings(ctx, []domain.AgentLimitReading{{
		AccountID: "device-grok", Provider: domain.AgentAccountProviderGrok, Plan: "SuperGrok", WindowID: "weekly", Label: "Weekly",
		DurationMinutes: 10080, UsedPercent: 21, ResetsAt: &resets, ReadAt: t0.Add(3 * time.Minute),
	}}))

	got, err := s.ListAgentLimitReadings(ctx, t0.Add(-time.Hour))
	mustNoError(t, err)
	if len(got) != 4 {
		t.Fatalf("readings = %+v, want the Claude, Codex, Agy, and Grok reads", got)
	}
	byAccount := make(map[string]domain.AgentLimitReading, len(got))
	for _, r := range got {
		byAccount[r.AccountID] = r
	}
	claude := byAccount["device-claude"]
	if claude.Email != "a@example.com" || claude.OrgID != "org-a" || claude.Plan != "max" || claude.DurationMinutes != 300 || claude.UsedPercent != 12 || !claude.ReadAt.Equal(t0) ||
		claude.ResetsAt == nil || !claude.ResetsAt.Equal(resets) {
		t.Fatalf("claude reading = %+v", claude)
	}
	codex := byAccount["device-codex"]
	if codex.Provider != domain.AgentAccountProviderCodex || codex.ResetsAt != nil || codex.OrgID != "" {
		t.Fatalf("codex reading without a reset = %+v", codex)
	}
	agyReading := byAccount["device-agy"]
	if agyReading.Provider != domain.AgentAccountProviderAgy || agyReading.WindowID != "gemini-5h" || agyReading.UsedPercent != 15 {
		t.Fatalf("agy reading = %+v", agyReading)
	}
	grokReading := byAccount["device-grok"]
	if grokReading.Provider != domain.AgentAccountProviderGrok || grokReading.WindowID != "weekly" || grokReading.Plan != "SuperGrok" ||
		grokReading.DurationMinutes != 10080 || grokReading.UsedPercent != 21 {
		t.Fatalf("grok reading = %+v", grokReading)
	}

	mustNoError(t, s.RecordAgentLimitReadings(ctx, []domain.AgentLimitReading{reading(t0.Add(15*24*time.Hour), 30)}))
	got, err = s.ListAgentLimitReadings(ctx, t0.Add(-time.Hour))
	mustNoError(t, err)
	if len(got) != 1 || got[0].UsedPercent != 30 {
		t.Fatalf("after 15 days readings = %+v, want only the new one", got)
	}
}

func TestLimitHistoryOffUntilTurnedOn(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	if s.LimitHistoryEnabled(ctx) {
		t.Fatal("limit history is on before anything turned it on")
	}
	mustNoError(t, s.SetLimitHistory(ctx, true, time.Now()))
	if !s.LimitHistoryEnabled(ctx) {
		t.Fatal("limit history stayed off after turning it on")
	}
	mustNoError(t, s.SetLimitHistory(ctx, false, time.Now()))
	if s.LimitHistoryEnabled(ctx) {
		t.Fatal("limit history stayed on after turning it off")
	}
}
