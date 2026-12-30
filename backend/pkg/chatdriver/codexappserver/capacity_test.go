package codexappserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver/codexappserver/codexproto"
)

func TestCapacityNormalizationIncludesBucketsAndRejectsMalformedWindows(t *testing.T) {
	var envelope capacityReadEnvelope
	err := json.Unmarshal([]byte(`{
		"rateLimits":{"limitId":"codex","planType":"pro","primary":{"usedPercent":81,"windowDurationMins":300,"resetsAt":4102444800},"secondary":{"usedPercent":101}},
		"rateLimitsByLimitId":{"spark":{"limitId":"spark","limitName":"Spark","primary":{"usedPercent":25}},"alpha":{"limitId":"alpha","primary":{"usedPercent":10}}},
		"rateLimitResetCredits":{"availableCount":2,"credits":[{"id":"opaque","grantedAt":1,"expiresAt":4102444800,"resetType":"codexRateLimits","status":"available"}]}
	}`), &envelope)
	if err != nil {
		t.Fatal(err)
	}
	observed := capacityObservationFromEnvelope(envelope, time.Unix(1, 0), false)
	if observed.Plan == nil || *observed.Plan != "pro" || observed.Overall == nil || observed.Overall.Primary == nil {
		t.Fatalf("overall = %#v", observed)
	}
	if observed.Overall.Secondary != nil || !observed.Overall.InvalidWindow {
		t.Fatalf("out-of-range window was accepted or not flagged: %#v", observed.Overall)
	}
	if observed.AdditionalBuckets[0].InvalidWindow || observed.DroppedBucket {
		t.Fatalf("absent window or valid bucket was flagged: %#v", observed)
	}
	envelope.RateLimitsByLimitID["codex"] = capacityWireBucket{LimitID: new("codex"), Primary: &capacityWireWindow{UsedPercent: new(81.0), WindowDurationMins: new(int64(300)), ResetsAt: new(int64(4102444800))}, Secondary: &capacityWireWindow{UsedPercent: new(101.0)}}
	if capacityObservationFromEnvelope(envelope, time.Unix(1, 0), false).DroppedBucket {
		t.Fatal("duplicate bucket matching the overall bucket was flagged")
	}
	envelope.RateLimitsByLimitID["codex"] = capacityWireBucket{LimitID: new("codex"), Primary: &capacityWireWindow{UsedPercent: new(100.0)}}
	if !capacityObservationFromEnvelope(envelope, time.Unix(1, 0), false).DroppedBucket {
		t.Fatal("duplicate bucket disagreeing with the overall bucket was not flagged")
	}
	delete(envelope.RateLimitsByLimitID, "codex")
	envelope.RateLimitsByLimitID["bad"] = capacityWireBucket{LimitID: new(strings.Repeat("x", 161))}
	if !capacityObservationFromEnvelope(envelope, time.Unix(1, 0), false).DroppedBucket {
		t.Fatal("bucket with an invalid limit id was dropped without a flag")
	}
	if len(observed.AdditionalBuckets) != 2 || observed.AdditionalBuckets[0].LimitID != "alpha" || observed.AdditionalBuckets[1].LimitID != "spark" || observed.AdditionalBuckets[1].Reached != domain.CodexCapacityNotReached {
		t.Fatalf("additional buckets = %#v", observed.AdditionalBuckets)
	}
	if observed.ResetCredits == nil || observed.ResetCredits.AvailableCount != 2 || observed.ResetCredits.NearestExpiresAt == nil {
		t.Fatalf("reset credits = %#v", observed.ResetCredits)
	}
}

func TestCapacityNormalizationRejectsNonFinitePercent(t *testing.T) {
	nan := math.NaN()
	if got := normalizeCapacityWindow(&capacityWireWindow{UsedPercent: &nan}); got != nil {
		t.Fatalf("NaN capacity window was accepted: %#v", got)
	}
	infinite := math.Inf(1)
	if got := normalizeCapacityWindow(&capacityWireWindow{UsedPercent: &infinite}); got != nil {
		t.Fatalf("infinite capacity window was accepted: %#v", got)
	}
}

func TestCapacityIgnoresUnencodableResetTimes(t *testing.T) {
	var envelope capacityReadEnvelope
	if err := json.Unmarshal([]byte(`{"rateLimits":{"primary":{"usedPercent":100,"resetsAt":1785664860000},"secondary":null},
		"rateLimitResetCredits":{"availableCount":1,"credits":[{"status":"available","expiresAt":1785664860000}]}}`), &envelope); err != nil {
		t.Fatal(err)
	}
	got := capacityObservationFromEnvelope(envelope, time.Unix(1785664800, 0), false)
	if _, err := json.Marshal(got); err != nil {
		t.Fatal(err)
	}
	if got.AutoResumeResetsAt != nil || got.Overall.Primary.ResetsAt != nil || got.ResetCredits.NearestExpiresAt != nil {
		t.Fatalf("invalid timestamp used as reset or credit deadline: %+v", got)
	}
}

func TestSparseCapacityNormalizationKeepsUnknownReachedState(t *testing.T) {
	var envelope capacityReadEnvelope
	if err := json.Unmarshal([]byte(`{"rateLimits":{"limitId":"codex","primary":{"usedPercent":10}}}`), &envelope); err != nil {
		t.Fatal(err)
	}
	observed := capacityObservationFromEnvelope(envelope, time.Now(), true)
	if observed.Overall == nil || observed.Overall.Reached != domain.CodexCapacityReachUnknown {
		t.Fatalf("reached = %#v", observed.Overall)
	}
}

func TestCapacityAutoResumeResetRetainsNativeSafety(t *testing.T) {
	now := time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)
	const single = `{"primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null}`
	for _, tc := range []struct {
		name    string
		body    string
		partial bool
		reset   int64
	}{
		{"complete default codex identity", `{"rateLimits":` + single + `}`, false, 1785664860},
		{"all saturated windows wait for latest", `{"rateLimits":{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":{"usedPercent":100,"resetsAt":1785664920}}}`, false, 1785664920},
		{"duplicate canonical bucket", `{"rateLimits":` + single + `,"rateLimitsByLimitId":{"codex":` + single + `}}`, false, 1785664860},
		{"conflicting canonical bucket", `{"rateLimits":` + single + `,"rateLimitsByLimitId":{"codex":{"primary":{"usedPercent":10},"secondary":null}}}`, false, 0},
		{"additional bucket is ambiguous", `{"rateLimits":` + single + `,"rateLimitsByLimitId":{"model":` + single + `}}`, false, 0},
		{"partial observation", `{"rateLimits":` + single + `}`, true, 0},
		{"omitted window is unknown", `{"rateLimits":{"primary":{"usedPercent":100,"resetsAt":1785664860}}}`, false, 0},
		{"other limit identity", `{"rateLimits":{"limitId":"other","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null}}`, false, 0},
		{"spend control", `{"rateLimits":{"primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null,"spendControlReached":true}}`, false, 0},
		{"nonrolling refusal", `{"rateLimits":{"primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null,"rateLimitReachedType":"workspace_member_usage_limit_reached"}}`, false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var envelope capacityReadEnvelope
			if err := json.Unmarshal([]byte(tc.body), &envelope); err != nil {
				t.Fatal(err)
			}
			got := capacityObservationFromEnvelope(envelope, now, tc.partial)
			if (tc.reset == 0 && got.AutoResumeResetsAt != nil) ||
				(tc.reset != 0 && (got.AutoResumeResetsAt == nil || got.AutoResumeResetsAt.Unix() != tc.reset)) {
				t.Fatalf("safe account reset = %v, want Unix %d", got.AutoResumeResetsAt, tc.reset)
			}
		})
	}
}

func TestSafeCapacityReadErrorRedactsProviderMessage(t *testing.T) {
	raw := fmt.Errorf("rate limit read failed: %w", &rpcError{
		Code:    -32000,
		Message: "request rejected for secret-account@example.com with token secret-token",
	})

	got := safeCapacityReadError(raw)

	if !errors.Is(got, ports.ErrCodexCapacityRequestRejected) {
		t.Fatalf("error = %v, want safe provider rejection", got)
	}
	if strings.Contains(got.Error(), "secret-account") || strings.Contains(got.Error(), "secret-token") {
		t.Fatalf("safe error leaked provider details: %v", got)
	}
}

func TestSafeCapacityReadErrorIdentifiesRevokedOAuthToken(t *testing.T) {
	raw := fmt.Errorf("rate limit read failed: %w", &rpcError{
		Code:    -32603,
		Message: `usage failed: 401 Unauthorized; body={"code":"token_revoked","detail":"secret-account@example.com"}`,
	})

	got := safeCapacityReadError(raw)

	if !errors.Is(got, ports.ErrCodexOAuthTokenRevoked) {
		t.Fatalf("error = %v, want safe revoked-token error", got)
	}
	if strings.Contains(got.Error(), "secret-account") {
		t.Fatalf("safe error leaked provider details: %v", got)
	}
	if isRevokedOAuthTokenError(&rpcError{Code: -32603, Message: "token_revoked without a 401 response"}) {
		t.Fatal("an ambiguous provider message was classified as a revoked OAuth token")
	}
}

func TestSafeCapacityReadErrorClassifiesTransportAndContextFailures(t *testing.T) {
	if got := safeCapacityReadError(errors.New("connection failed with private details")); !errors.Is(got, ports.ErrCodexCapacityProviderUnavailable) {
		t.Fatalf("transport error = %v, want provider unavailable", got)
	}
	if got := safeCapacityReadError(context.DeadlineExceeded); !errors.Is(got, context.DeadlineExceeded) {
		t.Fatalf("deadline error = %v, want deadline exceeded", got)
	}
	if got := safeCapacityReadError(context.Canceled); !errors.Is(got, context.Canceled) {
		t.Fatalf("cancelled error = %v, want context cancelled", got)
	}
}

func TestUsageNormalizationNamesUnitsAndSelectsLatestValidDay(t *testing.T) {
	lifetime := int64(54571452296)
	peak := int64(2000000000)
	longestTurn := int64(26340)
	streak := int64(2)
	longestStreak := int64(99)
	observedAt := time.Date(2026, time.August, 31, 12, 0, 0, 0, time.FixedZone("IST", 5*60*60+30*60))
	observed := usageObservationFromResponse(codexproto.GetAccountTokenUsageResponse{
		DailyUsageBuckets: []codexproto.AccountTokenUsageDailyBucket{
			{StartDate: "2026-08-30", Tokens: 12},
			{StartDate: "not-a-date", Tokens: 99},
			{StartDate: "2026-08-31", Tokens: 34904480},
		},
		Summary: codexproto.AccountTokenUsageSummary{LifetimeTokens: &lifetime, PeakDailyTokens: &peak, LongestRunningTurnSec: &longestTurn, CurrentStreakDays: &streak, LongestStreakDays: &longestStreak},
	}, observedAt)
	if observed.LatestDayTokens == nil || *observed.LatestDayTokens != 34904480 || observed.LatestDayStartDate == nil || *observed.LatestDayStartDate != "2026-08-31" {
		t.Fatalf("latest day = %#v", observed)
	}
	if observed.LifetimeTokens == nil || *observed.LifetimeTokens != lifetime || observed.CurrentStreakDays == nil || *observed.CurrentStreakDays != streak {
		t.Fatalf("summary = %#v", observed)
	}
	if observed.PeakDailyTokens == nil || *observed.PeakDailyTokens != peak || observed.LongestRunningTurnSeconds == nil || *observed.LongestRunningTurnSeconds != longestTurn || observed.LongestStreakDays == nil || *observed.LongestStreakDays != longestStreak {
		t.Fatalf("extended summary = %#v", observed)
	}
	if observed.ObservedAt.Location() != time.UTC {
		t.Fatalf("observed at = %v, want UTC", observed.ObservedAt)
	}
}

// testNow is a fixed clock so the rate-limit reset arithmetic is deterministic. It
// is the emittedAtMs of the captured account/rateLimits/updated frame below,
// rounded to the second, which makes the expected remaining durations readable
// against the real resetsAt values.
var testNow = time.Unix(1785669503, 0)

// rateLimitsFrame is a verbatim account/rateLimits/updated params payload from a
// live pro account. usedPercent is a percentage, not a token count, and resetsAt
// is an absolute unix timestamp rather than a duration.
const rateLimitsFrame = `{"rateLimits":{"limitId":"codex","limitName":null,"primary":{"usedPercent":71,"windowDurationMins":10080,"resetsAt":1786159947},"secondary":null,"credits":{"hasCredits":false,"unlimited":false,"balance":"0"},"individualLimit":null,"spendControlReached":null,"planType":"pro","rateLimitReachedType":null}}`

func TestNormalizeRateLimits(t *testing.T) {
	ev := normalizeOne(t, "account/rateLimits/updated", rateLimitsFrame)

	if ev.Kind != ports.ChatEventRateLimits {
		t.Fatalf("kind = %q, want %q", ev.Kind, ports.ChatEventRateLimits)
	}
	if ev.RateLimits == nil {
		t.Fatal("rate limit event carried no limits")
	}
	if ev.RateLimits.PrimaryUsedPercent != 71 {
		t.Fatalf("primary = %v, want 71", ev.RateLimits.PrimaryUsedPercent)
	}
	// This account reports no secondary window at all. Negative is the port's
	// "not reported"; zero would claim the quota is untouched, which is a much
	// more reassuring statement than "no such window".
	if ev.RateLimits.SecondaryUsedPercent >= 0 {
		t.Fatalf("secondary = %v, want negative for an unreported window",
			ev.RateLimits.SecondaryUsedPercent)
	}
	if ev.RateLimits.SecondaryResetsInSeconds != 0 {
		t.Fatalf("secondary resets = %d, want 0", ev.RateLimits.SecondaryResetsInSeconds)
	}
	// 1786159947 - 1785669503, the remaining seconds of a 7 day window.
	if got := ev.RateLimits.PrimaryResetsInSeconds; got != 490444 {
		t.Fatalf("primary resets in %d, want 490444", got)
	}
	if ev.RateLimits.PlanLabel != "pro" {
		t.Fatalf("plan = %q, want pro", ev.RateLimits.PlanLabel)
	}
}

// A reset instant already in the past has nothing left to wait for. Reporting the
// negative remainder would render as a window that refills in the past.
func TestNormalizeRateLimitsFloorsElapsedReset(t *testing.T) {
	ev := normalizeOne(t, "account/rateLimits/updated",
		`{"rateLimits":{"primary":{"usedPercent":12,"resetsAt":1,"windowDurationMins":300},"planType":"plus"}}`)
	if ev.RateLimits.PrimaryResetsInSeconds != 0 {
		t.Fatalf("resets in %d, want 0", ev.RateLimits.PrimaryResetsInSeconds)
	}
	if ev.RateLimits.PrimaryUsedPercent != 12 {
		t.Fatalf("primary = %v", ev.RateLimits.PrimaryUsedPercent)
	}
}

// A window reported as genuinely empty is not the same as an absent one, so 0 must
// survive as 0 rather than collapsing into the negative "not reported" signal.
func TestNormalizeRateLimitsKeepsReportedZero(t *testing.T) {
	ev := normalizeOne(t, "account/rateLimits/updated",
		`{"rateLimits":{"primary":{"usedPercent":0,"windowDurationMins":10080,"resetsAt":1786274031},"secondary":{"usedPercent":40,"resetsAt":1785670000},"planType":"pro"}}`)
	if ev.RateLimits.PrimaryUsedPercent != 0 {
		t.Fatalf("primary = %v, want a reported 0", ev.RateLimits.PrimaryUsedPercent)
	}
	if ev.RateLimits.SecondaryUsedPercent != 40 {
		t.Fatalf("secondary = %v, want 40", ev.RateLimits.SecondaryUsedPercent)
	}
	if ev.RateLimits.SecondaryResetsInSeconds != 497 {
		t.Fatalf("secondary resets in %d, want 497", ev.RateLimits.SecondaryResetsInSeconds)
	}
}

func normalizeOne(t *testing.T, method, params string) ports.ChatEvent {
	t.Helper()
	events := normalizeNotification(notification{Method: method, Params: json.RawMessage(params)}, testNow)
	if len(events) != 1 {
		t.Fatalf("normalize(%s) produced %d events, want 1", method, len(events))
	}
	return events[0]
}

func TestNormalizeRateLimitsToleratesMalformedParams(t *testing.T) {
	events := normalizeNotification(notification{Method: "account/rateLimits/updated", Params: json.RawMessage(`"not an object"`)}, testNow)
	if len(events) != 0 {
		t.Fatalf("events = %+v, want none", events)
	}
}
