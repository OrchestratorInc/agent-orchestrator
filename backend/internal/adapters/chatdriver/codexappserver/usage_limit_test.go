package codexappserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// These fixtures use the native account/rateLimits/updated and TurnError shapes
// from Codex's app-server schema. They do not contact a live provider or exhaust
// quota. Display-only dates intentionally lack a timezone and remain unusable.
const codexQuotaCopy = "You've hit your usage limit. Try again at Aug 2nd, 2026 3:31 PM."

func TestCodexUsageLimitNativeErrors(t *testing.T) {
	for _, tc := range []struct {
		name    string
		reason  string
		message string
		quota   bool
		auth    bool
	}{
		{"typed quota with generic copy", `"usageLimitExceeded"`, "Please try again later.", true, false},
		{"typed quota without copy", `"usageLimitExceeded"`, "", true, false},
		{"typed quota with display date", `"usageLimitExceeded"`, codexQuotaCopy, true, false},
		{"throttling is not quota", `"rateLimitExceeded"`, "Too many requests.", false, false},
		{"context exhaustion is not quota", `"contextWindowExceeded"`, "Context window exceeded.", false, false},
		{"session budget is not quota", `"sessionBudgetExceeded"`, "Session budget exceeded.", false, false},
		{"unauthorized keeps authentication path", `"unauthorized"`, "Please sign in.", false, true},
		{"transport status is not quota", `{"httpConnectionFailed":{"httpStatusCode":429}}`, "Request failed.", false, false},
		{"untyped generic copy is not quota", `null`, "Please try again later.", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			failure := fmt.Sprintf(`{"message":%q,"codexErrorInfo":%s}`, tc.message, tc.reason)
			for _, method := range []string{"error", "turn/completed"} {
				params := `{"threadId":"thread-1","turnId":"turn-1","willRetry":false,"error":` + failure + `}`
				if method == "turn/completed" {
					params = `{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed","error":` + failure + `}}`
				}
				ev := normalizeOne(t, method, params)
				if ev.Err == nil || errors.Is(ev.Err, ports.ErrChatAuthRequired) != tc.auth {
					t.Fatalf("%s failure/auth = %v", method, ev.Err)
				}
				limit := domain.ParseConversationUsageLimit(ev.Err.Error(), nil)
				if (limit != nil) != tc.quota || (limit != nil && limit.ResetsAt != nil) {
					t.Fatalf("%s limit = %#v, error = %v", method, limit, ev.Err)
				}
				if !strings.Contains(ev.Err.Error(), tc.message) {
					t.Fatalf("%s discarded provider copy: %v", method, ev.Err)
				}
			}
		})
	}
}

func TestCodexUsageLimitResetWindows(t *testing.T) {
	now := time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)
	const firstReset = int64(1785664860)
	const secondReset = int64(1785664920)
	for _, tc := range []struct {
		name   string
		bucket string
		reset  int64
	}{
		{"primary saturated", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null}`, firstReset},
		{"secondary saturated", `{"limitId":"codex","primary":{"usedPercent":20},"secondary":{"usedPercent":100,"resetsAt":1785664920}}`, secondReset},
		{"both saturated waits for latest", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":{"usedPercent":100,"resetsAt":1785664920}}`, secondReset},
		{"explicit rolling refusal", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null,"rateLimitReachedType":"rate_limit_reached"}`, firstReset},
		{"other saturated window missing reset", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":{"usedPercent":100}}`, 0},
		{"elapsed reset", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664800},"secondary":null}`, 0},
		{"missing saturation", `{"limitId":"codex","primary":{"resetsAt":1785664860},"secondary":null}`, 0},
		{"not saturated", `{"limitId":"codex","primary":{"usedPercent":99,"resetsAt":1785664860},"secondary":null}`, 0},
		{"invalid percent", `{"limitId":"codex","primary":{"usedPercent":101,"resetsAt":1785664860},"secondary":null}`, 0},
		{"sparse update omits secondary", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860}}`, 0},
		{"sparse update omits primary", `{"limitId":"codex","secondary":{"usedPercent":100,"resetsAt":1785664860}}`, 0},
		{"unidentified bucket", `{"primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null}`, 0},
		{"model specific bucket", `{"limitId":"codex_other_model","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null}`, 0},
		{"spend control has no safe rolling deadline", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null,"spendControlReached":true}`, 0},
		{"credits depleted has no safe rolling deadline", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null,"rateLimitReachedType":"workspace_owner_credits_depleted"}`, 0},
		{"member spend cap has no safe rolling deadline", `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":null,"rateLimitReachedType":"workspace_member_usage_limit_reached"}`, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var tracker usageLimitTracker
			tracker.observe(usageLimitNotification("turn/started", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress"}}`), "thread-1", now)
			tracker.observe(usageLimitNotification("account/rateLimits/updated", `{"rateLimits":`+tc.bucket+`}`), "thread-1", now)
			ev := normalizeOne(t, "turn/completed", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed","error":{"message":"`+codexQuotaCopy+`","codexErrorInfo":"usageLimitExceeded"}}}`)
			ev = tracker.decorate(ev, now)
			assertCodexQuotaReset(t, ev, tc.reset)
			if tracker.turnID != "" || !tracker.resetAt.IsZero() {
				t.Fatalf("completed turn retained quota metadata: %#v", tracker)
			}
			if ev.Err.Error() != codexQuotaCopy {
				t.Fatalf("durable copy = %q, want %q", ev.Err, codexQuotaCopy)
			}
		})
	}
}

// Codex sends sparse rolling updates: a value it does not include is unchanged,
// not cleared. Merging them within the turn keeps a reset reported earlier.
func TestCodexUsageLimitSparseUpdatesMergeWithinTurn(t *testing.T) {
	now := time.Date(2026, 8, 2, 10, 0, 0, 0, time.UTC)
	const firstReset = int64(1785664860)
	const secondReset = int64(1785664920)
	const complete = `{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":1785664860},"secondary":{"usedPercent":10,"resetsAt":1785660000}}`
	for _, tc := range []struct {
		name   string
		bucket []string
		reset  int64
	}{
		{"a sparse window update keeps the earlier window", []string{complete, `{"primary":{"usedPercent":100}}`}, firstReset},
		{"a sparse update without a reset keeps the earlier one", []string{complete, `{"primary":{"usedPercent":100,"windowDurationMins":300}}`}, firstReset},
		{"a changed window duration drops the earlier reset", []string{`{"limitId":"codex","primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":1785664860},"secondary":{"usedPercent":10}}`, `{"primary":{"usedPercent":100,"windowDurationMins":10080}}`}, 0},
		{"another saturated window waits for its reset", []string{complete, `{"secondary":{"usedPercent":100,"resetsAt":1785664920}}`}, secondReset},
		{"a recovered window stops counting as saturated", []string{complete, `{"primary":{"usedPercent":20}}`}, 0},
		{"a sparse update without an earlier snapshot stays unknown", []string{`{"primary":{"usedPercent":100,"resetsAt":1785664860}}`}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var tracker usageLimitTracker
			tracker.observe(usageLimitNotification("turn/started", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress"}}`), "thread-1", now)
			for _, bucket := range tc.bucket {
				tracker.observe(usageLimitNotification("account/rateLimits/updated", `{"rateLimits":`+bucket+`}`), "thread-1", now)
			}
			ev := normalizeOne(t, "turn/completed", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed","error":{"message":"`+codexQuotaCopy+`","codexErrorInfo":"usageLimitExceeded"}}}`)
			ev = tracker.decorate(ev, now)
			assertCodexQuotaReset(t, ev, tc.reset)
		})
	}
}

func TestCodexUsageLimitNotificationOrdering(t *testing.T) {
	const reset = int64(4102444800) // 2100-01-01T00:00:00Z, safely future for pump's real clock.
	const start = `{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress"}}}`
	const window = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":4102444800},"secondary":null}}}`
	const sharedReset = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":4102444800},"secondary":{"usedPercent":20,"windowDurationMins":10080,"resetsAt":4102444800}}}}`
	const malformed = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":"invalid"}}}`
	const changedDuration = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":{"windowDurationMins":10080}}}}`
	const changedSecondaryDuration = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"secondary":{"windowDurationMins":20160}}}}`
	const changedDurationBelowLimit = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":{"usedPercent":20,"windowDurationMins":10080}}}}`
	const changedDurationWithZeroReset = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":{"usedPercent":20,"windowDurationMins":10080,"resetsAt":0}}}}`
	const recovered = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":{"usedPercent":20,"windowDurationMins":300}}}}`
	const recoveredWithNewReset = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":{"usedPercent":20,"resetsAt":4102444860}}}}`
	const spendCap = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"spendControlReached":true}}}`
	const sparse = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":100,"resetsAt":4102444800}}}}`
	const otherBucket = `{"method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex_other_model","primary":{"usedPercent":100,"resetsAt":4102444800},"secondary":null}}}`
	const failure = `{"method":"error","params":{"threadId":"thread-1","turnId":"turn-1","willRetry":false,"error":{"message":"` + codexQuotaCopy + `","codexErrorInfo":"usageLimitExceeded"}}}`
	const completed = `{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed"}}}`
	const failedWithError = `{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed","error":{"message":"` + codexQuotaCopy + `","codexErrorInfo":"usageLimitExceeded"}}}}`
	const childFailure = `{"method":"error","params":{"threadId":"child-thread","turnId":"turn-1","error":{"message":"` + codexQuotaCopy + `","codexErrorInfo":"usageLimitExceeded"}}}`
	for _, tc := range []struct {
		name   string
		frames []string
		resets []int64
	}{
		{"terminal error survives completion without error", []string{start, window, failure, completed}, []int64{reset, reset}},
		{"error only on completion", []string{start, window, failedWithError}, []int64{reset}},
		{"error and completion both retain reset", []string{start, window, failure, failedWithError}, []int64{reset, reset}},
		{"pre-turn account cache is not reused", []string{window, start, failure, completed}, []int64{0, 0}},
		{"missing turn start stays unknown", []string{window, failure, completed}, []int64{0, 0}},
		{"late account observation does not rewrite terminal error", []string{start, failure, window, completed}, []int64{0, 0}},
		{"new turn clears old observation", []string{start, window, failure, completed, start, failure, completed}, []int64{reset, reset, 0, 0}},
		{"child failure cannot borrow root deadline", []string{start, window, childFailure, failure, completed}, []int64{0, reset, reset}},
		{"other bucket invalidates earlier codex observation", []string{start, window, otherBucket, failure, completed}, []int64{0, 0}},
		{"later codex update cannot resolve bucket ambiguity", []string{start, otherBucket, window, failure, completed}, []int64{0, 0}},
		{"partial update keeps earlier complete observation", []string{start, window, sparse, failure, completed}, []int64{reset, reset}},
		{"malformed update invalidates earlier complete observation", []string{start, window, malformed, failure, completed}, []int64{0, 0}},
		{"malformed update invalidates cached failure reset", []string{start, window, failure, malformed, completed}, []int64{reset, 0}},
		{"changed window duration invalidates cached failure reset", []string{start, window, failure, changedDuration, completed}, []int64{reset, 0}},
		{"changed duration below limit invalidates cached failure reset", []string{start, window, failure, changedDurationBelowLimit, completed}, []int64{reset, 0}},
		{"zero reset on changed duration invalidates cached failure reset", []string{start, window, failure, changedDurationWithZeroReset, completed}, []int64{reset, 0}},
		{"other bucket invalidates cached failure reset", []string{start, window, failure, otherBucket, completed}, []int64{reset, 0}},
		{"spend cap invalidates cached failure reset", []string{start, window, failure, spendCap, completed}, []int64{reset, 0}},
		{"same window recovery preserves cached failure reset", []string{start, window, failure, recovered, completed}, []int64{reset, reset}},
		{"changed unrelated window preserves cached failure reset", []string{start, sharedReset, failure, recovered, changedSecondaryDuration, completed}, []int64{reset, reset}},
		{"revised reset then changed duration invalidates cached failure reset", []string{start, window, failure, recoveredWithNewReset, changedDuration, completed}, []int64{reset, 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv, srv := openProviderFailureConversation(t)
			for _, frame := range tc.frames {
				srv.push(frame)
			}
			srv.push(`{"method":"thread/name/updated","params":{"threadId":"thread-1","threadName":"sentinel"}}`)
			var seen int
			deadline := time.After(5 * time.Second)
			for {
				select {
				case ev := <-conv.Events():
					if ev.Kind == ports.ChatEventTurnCompleted && ev.TurnState == domain.TurnStateFailed && ev.Err == nil {
						t.Fatalf("failed completion lost the durable quota refusal: %#v", ev)
					}
					if ev.Err != nil {
						if seen >= len(tc.resets) {
							t.Fatalf("unexpected extra failure: %v", ev.Err)
						}
						assertCodexQuotaReset(t, ev, tc.resets[seen])
						seen++
					}
					if ev.Kind == ports.ChatEventThreadRenamed {
						if seen != len(tc.resets) {
							t.Fatalf("received %d failures, want %d", seen, len(tc.resets))
						}
						return
					}
				case <-deadline:
					t.Fatal("timed out awaiting quota sequence")
				}
			}
		})
	}
}

// Codex marks a thread systemError on every error until its next turn starts,
// a usage-limit refusal included. The thread is fine and the refusal has its own
// failure card, so AO must not report it as a broken thread, whichever of the
// status and the error Codex sends first.
func TestCodexUsageLimitDoesNotReportBrokenThread(t *testing.T) {
	const start = `{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress"}}}`
	const quota = `{"method":"error","params":{"threadId":"thread-1","turnId":"turn-1","willRetry":false,"error":{"message":"` + codexQuotaCopy + `","codexErrorInfo":"usageLimitExceeded"}}}`
	const network = `{"method":"error","params":{"threadId":"thread-1","turnId":"turn-1","willRetry":false,"error":{"message":"Network failed."}}}`
	const quotaCompleted = `{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed","error":{"message":"` + codexQuotaCopy + `","codexErrorInfo":"usageLimitExceeded"}}}}`
	const completed = `{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed"}}}`
	const systemError = `{"method":"thread/status/changed","params":{"threadId":"thread-1","status":{"type":"systemError"}}}`
	const idleStatus = `{"method":"thread/status/changed","params":{"threadId":"thread-1","status":{"type":"idle"}}}`
	const childSystemError = `{"method":"thread/status/changed","params":{"threadId":"child-thread","status":{"type":"systemError"}}}`
	const idle = domain.ThreadStatusIdle
	const broken = domain.ThreadStatusSystemError
	for _, tc := range []struct {
		name   string
		frames []string
		want   []domain.ThreadStatus
	}{
		{"status after refusal", []string{start, quota, systemError, completed}, []domain.ThreadStatus{idle}},
		{"status before refusal is corrected", []string{start, systemError, quota, completed}, []domain.ThreadStatus{broken, idle}},
		{"refusal only on completion", []string{start, systemError, quotaCompleted}, []domain.ThreadStatus{broken, idle}},
		{"status after completion", []string{start, quota, completed, systemError}, []domain.ThreadStatus{idle}},
		{"other errors stay system errors", []string{start, network, systemError, completed}, []domain.ThreadStatus{broken}},
		{"later error replaces the refusal", []string{start, quota, network, systemError}, []domain.ThreadStatus{broken}},
		{"later error restores a hidden status", []string{start, quota, systemError, network}, []domain.ThreadStatus{idle, broken}},
		{"later error restores a corrected status", []string{start, systemError, quota, network}, []domain.ThreadStatus{broken, idle, broken}},
		{"native idle after the refusal stays idle", []string{start, quota, systemError, idleStatus, network}, []domain.ThreadStatus{idle, idle}},
		{"next turn forgets the refusal", []string{start, quota, completed, start, systemError}, []domain.ThreadStatus{broken}},
		{"child thread is not the root's refusal", []string{start, quota, childSystemError}, []domain.ThreadStatus{broken}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conv, srv := openProviderFailureConversation(t)
			for _, frame := range tc.frames {
				srv.push(frame)
			}
			srv.push(`{"method":"thread/name/updated","params":{"threadId":"thread-1","threadName":"sentinel"}}`)
			var got []domain.ThreadStatus
			deadline := time.After(5 * time.Second)
			for {
				select {
				case ev := <-conv.Events():
					if ev.Kind == ports.ChatEventThreadState && ev.ThreadState != nil {
						got = append(got, ev.ThreadState.Status)
					}
					if ev.Kind == ports.ChatEventThreadRenamed {
						if fmt.Sprint(got) != fmt.Sprint(tc.want) {
							t.Fatalf("thread statuses = %v, want %v", got, tc.want)
						}
						return
					}
				case <-deadline:
					t.Fatal("timed out awaiting thread statuses")
				}
			}
		})
	}
}

func TestCodexUsageLimitTerminalFallbackSafety(t *testing.T) {
	now := testNow
	const quota = `{"threadId":"thread-1","turnId":"turn-1","error":{"message":"` + codexQuotaCopy + `","codexErrorInfo":"usageLimitExceeded"}}`
	for _, tc := range []struct {
		name       string
		completion string
		intervene  string
		wantError  string
	}{
		{"successful completion does not inherit quota", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}`, "", ""},
		{"interrupted completion does not inherit quota", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"interrupted"}}`, "", ""},
		{"another turn cannot inherit quota", `{"threadId":"thread-1","turn":{"id":"turn-2","status":"failed"}}`, "", ""},
		{"child completion with same ID cannot inherit quota", `{"threadId":"child-thread","turn":{"id":"turn-1","status":"failed"}}`, "", ""},
		{"attached failure remains authoritative", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed","error":{"message":"Network failed."}}}`, "", "Network failed."},
		{"later unrelated error clears quota fallback", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed"}}`, `{"threadId":"thread-1","turnId":"turn-1","error":{"message":"Network failed."}}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tracker := usageLimitTracker{threadID: "thread-1", turnID: "turn-1"}
			tracker.decorate(normalizeOne(t, "error", quota), now)
			if tc.intervene != "" {
				tracker.decorate(normalizeOne(t, "error", tc.intervene), now)
			}
			ev := tracker.decorate(normalizeOne(t, "turn/completed", tc.completion), now)
			message := ""
			if ev.Err != nil {
				message = ev.Err.Error()
			}
			if message != tc.wantError {
				t.Fatalf("completion error = %q, want %q", message, tc.wantError)
			}
			if ev.ProviderConversationID != "thread-1" || ev.ProviderTurnID != "turn-1" {
				root := tracker.decorate(normalizeOne(t, "turn/completed", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed"}}`), now)
				assertCodexQuotaReset(t, root, 0)
			}
		})
	}
}

func TestCodexUsageLimitHistoricalTypedErrorKeepsUnknownReset(t *testing.T) {
	conv, srv := openProviderFailureConversation(t)
	srv.reply("thread/read", `{"thread":{"id":"thread-1","turns":[{"id":"turn-a","status":"failed","error":{"message":"Try again later.","codexErrorInfo":"usageLimitExceeded"}}]}}`)
	events, err := conv.ReadHistory(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 2 || events[1].Err == nil || events[1].TurnState != domain.TurnStateFailed {
		t.Fatalf("historical quota outcome = %#v", events)
	}
	limit := domain.ParseConversationUsageLimit(events[1].Err.Error(), nil)
	if limit == nil || limit.ResetsAt != nil || !strings.Contains(events[1].Err.Error(), "Try again later.") {
		t.Fatalf("historical quota invented reset or lost copy: %#v, %v", limit, events[1].Err)
	}
}

func TestCodexUsageLimitMetadataDoesNotReclassifyOtherErrors(t *testing.T) {
	now := testNow
	tracker := usageLimitTracker{threadID: "thread-1", turnID: "turn-1", resetAt: now.Add(time.Hour)}
	ev := normalizeOne(t, "turn/completed", `{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed","error":{"message":"Too many requests.","codexErrorInfo":"rateLimitExceeded"}}}`)
	ev = tracker.decorate(ev, now)
	if ev.Err == nil || ev.Err.Error() != "Too many requests." || domain.ParseConversationUsageLimit(ev.Err.Error(), nil) != nil {
		t.Fatalf("native quota metadata reclassified throttling: %v", ev.Err)
	}
}

func usageLimitNotification(method, params string) notification {
	return notification{Method: method, Params: json.RawMessage(params)}
}

func assertCodexQuotaReset(t *testing.T, ev ports.ChatEvent, reset int64) {
	t.Helper()
	if ev.Err == nil || !strings.Contains(ev.Err.Error(), codexQuotaCopy) {
		t.Fatalf("quota failure lost provider explanation: %#v", ev)
	}
	if limit := domain.ParseConversationUsageLimit(ev.Err.Error(), nil); limit == nil || limit.ResetsAt != nil {
		t.Fatalf("quota failure = %#v; error = %v", limit, ev.Err)
	}
	if ev.UsageLimitResetsAt.IsZero() != (reset == 0) || (reset != 0 && ev.UsageLimitResetsAt.Unix() != reset) {
		t.Fatalf("quota reset = %v, want Unix %d", ev.UsageLimitResetsAt, reset)
	}
}
