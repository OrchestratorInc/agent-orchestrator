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

// A payload without unifiedWindows (older SDKs) is still read as before.
func TestClaudeRateLimitsReadsTopLevelWithoutUnifiedWindows(t *testing.T) {
	limits := claudeRateLimits(map[string]any{"_claude/rateLimit": map[string]any{
		"utilization": 0.8, "rateLimitType": "seven_day",
	}})
	if limits == nil || limits.PrimaryUsedPercent != 80 || limits.PlanLabel != "seven day" || limits.SecondaryUsedPercent != -1 {
		t.Fatalf("rate limits = %#v, want primary 80 named seven day", limits)
	}
}

// Near a limit Claude adds a top-level utilization for the one window
// rateLimitType names, which need not be the tightest. Both windows are still
// read, so a nearly spent weekly limit is not hidden behind the five-hour one.
func TestClaudeRateLimitsReadsBothWindowsInTheWarningState(t *testing.T) {
	limits := claudeRateLimits(map[string]any{"_claude/rateLimit": map[string]any{
		"status": "allowed_warning", "utilization": 0.8, "rateLimitType": "five_hour",
		"unifiedWindows": map[string]any{
			"five_hour": map[string]any{"utilization": 0.8},
			"seven_day": map[string]any{"utilization": 0.95},
		},
	}})
	if limits == nil || limits.PrimaryUsedPercent != 80 || limits.SecondaryUsedPercent != 95 || limits.PlanLabel != "five hour" {
		t.Fatalf("rate limits = %#v, want 80 and 95 named five hour", limits)
	}
}

// The top-level level fills in the window it names when unifiedWindows omits it.
func TestClaudeRateLimitsFillsTheNamedWindowFromTheTopLevel(t *testing.T) {
	week := float64(time.Now().Add(72 * time.Hour).Unix())
	limits := claudeRateLimits(map[string]any{"_claude/rateLimit": map[string]any{
		"utilization": 0.9, "rateLimitType": "seven_day", "resetsAt": week,
		"unifiedWindows": map[string]any{"five_hour": map[string]any{"utilization": 0.1}},
	}})
	if limits == nil || limits.PrimaryUsedPercent != 10 || limits.SecondaryUsedPercent != 90 ||
		limits.SecondaryResetsInSeconds < 71*3600 || limits.PlanLabel != "five hour" {
		t.Fatalf("rate limits = %#v, want 10 and 90 resetting in about 72h", limits)
	}
}

// A window whose stated reset has already passed is not reported: a zero
// countdown would read as "reset unknown" and keep its level indefinitely.
func TestClaudeRateLimitsDropsAWindowWhoseResetHasPassed(t *testing.T) {
	past := float64(time.Now().Add(-time.Minute).Unix())
	for name, tc := range map[string]struct {
		payload       map[string]any
		wantSecondary float64
	}{
		"unified windows": {map[string]any{"unifiedWindows": map[string]any{
			"five_hour": map[string]any{"utilization": 0.95, "resetsAt": past},
			"seven_day": map[string]any{"utilization": 0.2},
		}}, 20},
		"top level only": {map[string]any{"utilization": 0.95, "resetsAt": past, "rateLimitType": "five_hour"}, -1},
		"filled from the top level": {map[string]any{
			"utilization": 0.95, "resetsAt": past, "rateLimitType": "five_hour",
			"unifiedWindows": map[string]any{"seven_day": map[string]any{"utilization": 0.2}},
		}, 20},
	} {
		limits := claudeRateLimits(map[string]any{"_claude/rateLimit": tc.payload})
		if limits == nil || limits.PrimaryUsedPercent != -1 || limits.SecondaryUsedPercent != tc.wantSecondary {
			t.Errorf("%s: rate limits = %#v, want primary unreported and secondary %v", name, limits, tc.wantSecondary)
		}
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
