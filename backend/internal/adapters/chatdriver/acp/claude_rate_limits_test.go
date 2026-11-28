package acp

import (
	"math"
	"testing"
	"time"
)

func near(got, want float64) bool { return math.Abs(got-want) < 1e-9 }

// Current Claude SDKs send the level only under unifiedWindows; there is no
// top-level utilization any more. Payload as sent by claude-agent-acp 0.70.0.
func TestClaudeRateLimitsReadsUnifiedWindows(t *testing.T) {
	resetsAt := float64(time.Now().Add(72 * time.Hour).Unix())
	limits := claudeRateLimits(map[string]any{"_claude/rateLimit": map[string]any{
		"status":                "allowed",
		"resetsAt":              resetsAt,
		"rateLimitType":         "seven_day",
		"overageStatus":         "rejected",
		"overageDisabledReason": "org_level_disabled",
		"isUsingOverage":        false,
		"unifiedWindows": map[string]any{
			"seven_day": map[string]any{"utilization": 0.29, "resetsAt": resetsAt, "status": "allowed"},
		},
	}})
	if limits == nil {
		t.Fatal("no rate limits")
	}
	if !near(limits.SecondaryUsedPercent, 29) {
		t.Errorf("weekly used = %v, want 29", limits.SecondaryUsedPercent)
	}
	if limits.SecondaryResetsInSeconds < 71*3600 {
		t.Errorf("weekly resets in %ds, want about 72h", limits.SecondaryResetsInSeconds)
	}
	if limits.PrimaryUsedPercent != -1 {
		t.Errorf("five-hour used = %v, want -1 (not reported)", limits.PrimaryUsedPercent)
	}
}

// rateLimitType names one window, not necessarily the tightest: here it names
// the five-hour window at 10% while the weekly one is at 61%. Every window is
// read, and only the account-wide seven_day window is the weekly one.
func TestClaudeRateLimitsReadsEveryUnifiedWindow(t *testing.T) {
	hour := float64(time.Now().Add(time.Hour).Unix())
	week := float64(time.Now().Add(72 * time.Hour).Unix())
	limits := claudeRateLimits(map[string]any{"_claude/rateLimit": map[string]any{
		"status": "allowed", "resetsAt": hour, "rateLimitType": "five_hour",
		"unifiedWindows": map[string]any{
			"five_hour": map[string]any{"utilization": 0.1, "resetsAt": hour},
			"seven_day": map[string]any{"utilization": 0.61, "resetsAt": week},
			// A per-model bucket, not the account's weekly limit.
			"seven_day_overage_included": map[string]any{"utilization": 0.95, "resetsAt": week},
		},
	}})
	if limits == nil {
		t.Fatal("no rate limits")
	}
	if !near(limits.PrimaryUsedPercent, 10) || limits.PlanLabel != "five hour" || limits.PrimaryResetsInSeconds > 3600 {
		t.Errorf("five-hour slot = %v%% %q in %ds, want 10%% \"five hour\" within 1h",
			limits.PrimaryUsedPercent, limits.PlanLabel, limits.PrimaryResetsInSeconds)
	}
	if !near(limits.SecondaryUsedPercent, 61) || limits.SecondaryResetsInSeconds < 71*3600 {
		t.Errorf("weekly slot = %v%% in %ds, want 61%% in about 72h",
			limits.SecondaryUsedPercent, limits.SecondaryResetsInSeconds)
	}
}

// A top-level utilization (older SDKs) is still read as before.
func TestClaudeRateLimitsPrefersTopLevelUtilization(t *testing.T) {
	limits := claudeRateLimits(map[string]any{"_claude/rateLimit": map[string]any{
		"utilization": 0.8, "rateLimitType": "five_hour",
		"unifiedWindows": map[string]any{"five_hour": map[string]any{"utilization": 0.1}},
	}})
	if limits == nil || limits.PrimaryUsedPercent != 80 || limits.PlanLabel != "five hour" || limits.SecondaryUsedPercent != -1 {
		t.Fatalf("rate limits = %#v, want primary 80 named five hour", limits)
	}
}

// Percentages carry no floating-point noise: 0.29 is 29, not 28.999999999999996.
func TestClaudeRateLimitsRoundsPercentages(t *testing.T) {
	limits := claudeRateLimits(map[string]any{"_claude/rateLimit": map[string]any{
		"unifiedWindows": map[string]any{
			"five_hour": map[string]any{"utilization": 0.07},
			"seven_day": map[string]any{"utilization": 0.29},
		},
	}})
	if limits == nil || limits.PrimaryUsedPercent != 7 || limits.SecondaryUsedPercent != 29 {
		t.Fatalf("rate limits = %#v, want exactly 7 and 29", limits)
	}
}
