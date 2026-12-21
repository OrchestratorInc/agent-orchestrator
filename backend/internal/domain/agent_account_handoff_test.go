package domain

import (
	"testing"
	"time"
)

func TestHandoffHeadroomSelectsRequestBucket(t *testing.T) {
	claude := AgentAccountLimits{Windows: []AgentAccountLimitWindow{
		{ID: "five_hour", UsedPercent: 20},
		{ID: "seven_day", UsedPercent: 40},
		{ID: "seven_day_opus", UsedPercent: 100, Scope: "opus"},
		{ID: "seven_day_sonnet", UsedPercent: 10, Scope: "sonnet"},
	}}
	codex := AgentAccountLimits{Windows: []AgentAccountLimitWindow{
		{ID: "codex:Session (5h)", UsedPercent: 30},
		{ID: "spark:Spark · Weekly", UsedPercent: 100, Scope: "GPT-5.3-Codex-Spark"},
	}}
	agy := AgentAccountLimits{Windows: []AgentAccountLimitWindow{
		{ID: "gemini-5h", UsedPercent: 43, Scope: "Gemini"},
		{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini"},
		{ID: "3p-5h", UsedPercent: 0, Scope: "Claude and GPT"},
		{ID: "3p-weekly", UsedPercent: 1, Scope: "Claude and GPT"},
	}}
	for _, tc := range []struct {
		name     string
		limits   AgentAccountLimits
		provider AgentAccountProvider
		model    string
		ok       bool
		headroom float64
	}{
		{"claude sonnet ignores the full opus meter", claude, AgentAccountProviderClaude, "claude-sonnet-5", true, 60},
		{"claude opus counts its own meter", claude, AgentAccountProviderClaude, "claude-opus-5", false, 0},
		{"claude alias matches a display scope", AgentAccountLimits{Windows: []AgentAccountLimitWindow{{UsedPercent: 5}, {UsedPercent: 95, Scope: "Claude Opus 5"}}}, AgentAccountProviderClaude, "opus", true, 5},
		{"claude default model counts every meter", claude, AgentAccountProviderClaude, "", false, 0},
		{"an unknown codex model counts every bucket, so a full spark default rules it out", codex, AgentAccountProviderCodex, "", false, 0},
		{"codex model bucket counts for its model", codex, AgentAccountProviderCodex, "gpt-5.3-codex-spark", false, 0},
		{"codex other model ignores the spark bucket", codex, AgentAccountProviderCodex, "gpt-5.5", true, 70},
		{"codex model ignores a longer sibling bucket", codex, AgentAccountProviderCodex, "gpt-5.3-codex", true, 70},
		{"agy gemini model counts the gemini group", agy, AgentAccountProviderAgy, "gemini-4-neon-xhigh", false, 0},
		{"agy claude model matches the Claude and GPT group", agy, AgentAccountProviderAgy, "claude-opus-5-5-high", true, 99},
		{"agy gpt model matches the Claude and GPT group", agy, AgentAccountProviderAgy, "gpt-oss-120b", true, 99},
		{"agy unknown model counts every group", agy, AgentAccountProviderAgy, "", false, 0},
		{"agy incomplete reading verifies nothing", AgentAccountLimits{Incomplete: true, Windows: []AgentAccountLimitWindow{{ID: "3p-5h", UsedPercent: 0, Scope: "Claude and GPT"}}}, AgentAccountProviderAgy, "claude-opus-5-5-high", false, 0},
		{"a nearly full account still has room", AgentAccountLimits{Windows: []AgentAccountLimitWindow{{UsedPercent: 98}}}, AgentAccountProviderCodex, "", true, 2},
		{"a full account has no room", AgentAccountLimits{Windows: []AgentAccountLimitWindow{{UsedPercent: 100}}}, AgentAccountProviderCodex, "", false, 0},
		{"no meter verifies nothing", AgentAccountLimits{}, AgentAccountProviderClaude, "claude-opus-5", false, 0},
		{"only another model's meter verifies nothing", AgentAccountLimits{Windows: []AgentAccountLimitWindow{{UsedPercent: 1, Scope: "spark"}}}, AgentAccountProviderCodex, "gpt-5.5", false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			headroom, ok := tc.limits.HandoffHeadroom(tc.provider, tc.model)
			if ok != tc.ok || headroom != tc.headroom {
				t.Fatalf("HandoffHeadroom = %v, %v; want %v, %v", headroom, ok, tc.headroom, tc.ok)
			}
		})
	}
}

func TestAutoResumeResetForAgyScopes(t *testing.T) {
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	geminiReset := now.Add(48 * time.Hour)
	thirdPartyReset := now.Add(3 * time.Hour)
	past := now.Add(-time.Minute)

	for _, tc := range []struct {
		name   string
		limits AgentAccountLimits
		model  string
		want   *time.Time
	}{
		{
			name: "single saturated group without model",
			limits: AgentAccountLimits{Windows: []AgentAccountLimitWindow{
				{ID: "gemini-5h", UsedPercent: 43, Scope: "Gemini", ResetsAt: &thirdPartyReset},
				{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &geminiReset},
				{ID: "3p-weekly", UsedPercent: 1, Scope: "Claude and GPT"},
			}},
			want: &geminiReset,
		},
		{
			name: "both groups saturated is ambiguous without model",
			limits: AgentAccountLimits{Windows: []AgentAccountLimitWindow{
				{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &geminiReset},
				{ID: "3p-5h", UsedPercent: 100, Scope: "Claude and GPT", ResetsAt: &thirdPartyReset},
			}},
			want: nil,
		},
		{
			name: "both groups saturated resolves gemini model",
			limits: AgentAccountLimits{Windows: []AgentAccountLimitWindow{
				{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &geminiReset},
				{ID: "3p-5h", UsedPercent: 100, Scope: "Claude and GPT", ResetsAt: &thirdPartyReset},
			}},
			model: "gemini-4-neon-xhigh",
			want:  &geminiReset,
		},
		{
			name: "both groups saturated resolves claude model",
			limits: AgentAccountLimits{Windows: []AgentAccountLimitWindow{
				{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &geminiReset},
				{ID: "3p-5h", UsedPercent: 100, Scope: "Claude and GPT", ResetsAt: &thirdPartyReset},
			}},
			model: "claude-opus-5-5-high",
			want:  &thirdPartyReset,
		},
		{
			name: "elapsed or missing reset stays unknown",
			limits: AgentAccountLimits{Windows: []AgentAccountLimitWindow{
				{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &past},
			}},
			model: "gemini-4-neon-xhigh",
			want:  nil,
		},
		{
			name: "incomplete limits stay unknown",
			limits: AgentAccountLimits{
				Incomplete: true,
				Windows: []AgentAccountLimitWindow{
					{ID: "gemini-weekly", UsedPercent: 100, Scope: "Gemini", ResetsAt: &geminiReset},
				},
			},
			model: "gemini-4-neon-xhigh",
			want:  nil,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.limits.AutoResumeResetFor(AgentAccountProviderAgy, tc.model, now)
			if tc.want == nil {
				if got != nil {
					t.Fatalf("AutoResumeResetFor = %v, want nil", got)
				}
				return
			}
			if got == nil || !got.Equal(*tc.want) {
				t.Fatalf("AutoResumeResetFor = %v, want %v", got, tc.want)
			}
		})
	}
}
