package browser

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type usageCall struct {
	mode     string
	counters map[string]int64
}

type fakeUsageRecorder struct{ calls []usageCall }

func (f *fakeUsageRecorder) RecordUsageBrowserCounts(_ context.Context, _ domain.SessionID, mode string, counters map[string]int64) error {
	f.calls = append(f.calls, usageCall{mode: mode, counters: counters})
	return nil
}

type usageRuntime struct {
	value interface{}
	err   error
}

func (r *usageRuntime) Status() browserruntime.Status {
	return browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}
}

func (r *usageRuntime) Execute(context.Context, domain.SessionID, string, map[string]interface{}) (browserruntime.Result, error) {
	return browserruntime.Result{Value: r.value}, r.err
}

func TestUsageCountsRunsAndCommandsWithClosedErrorGroups(t *testing.T) {
	runArgs := func() map[string]interface{} {
		return map[string]interface{}{"title": "Check page", "code": "await page.goto('https://example.com')", "timeoutMs": 5000}
	}
	tests := []struct {
		name   string
		ctx    context.Context
		action string
		args   map[string]interface{}
		value  interface{}
		err    error
		mode   string
		want   map[string]int64
	}{
		{
			name: "ok run from mcp with images", ctx: WithEntry(context.Background(), EntryMCP), action: "run", args: runArgs(),
			value: map[string]interface{}{"ok": true, "truncated": true, "images": []interface{}{map[string]interface{}{}, map[string]interface{}{}}},
			mode:  "run", want: map[string]int64{"runs": 1, "ok": 1, "entry_mcp": 1, "duration_lt_1s": 1, "truncated": 1, "images": 2},
		},
		{
			name: "script failure uses the result code", ctx: context.Background(), action: "run", args: runArgs(),
			value: map[string]interface{}{"ok": false, "error": map[string]interface{}{"code": "REPL_TIMEOUT", "message": "private text"}},
			mode:  "run", want: map[string]int64{"runs": 1, "failed": 1, "entry_cli": 1, "duration_lt_1s": 1, "error_timeout": 1},
		},
		{
			name: "engine unavailable", ctx: context.Background(), action: "run", args: runArgs(),
			err:  browserruntime.CommandError{Code: "BROWSER_ENGINE_UNAVAILABLE", Message: "stub"},
			mode: "run", want: map[string]int64{"runs": 1, "failed": 1, "entry_cli": 1, "duration_lt_1s": 1, "error_engine_unavailable": 1},
		},
		{
			name: "unknown code is other", ctx: context.Background(), action: "snapshot",
			err:  browserruntime.CommandError{Code: "SOMETHING_https://private.example", Message: "x"},
			mode: "command", want: map[string]int64{"runs": 1, "failed": 1, "entry_cli": 1, "duration_lt_1s": 1, "error_other": 1},
		},
		{
			name: "cancelled command", ctx: context.Background(), action: "snapshot", err: context.Canceled,
			mode: "command", want: map[string]int64{"runs": 1, "cancelled": 1, "entry_cli": 1, "duration_lt_1s": 1},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			svc, _, token := newRunTestService(t, &usageRuntime{value: test.value, err: test.err}, "proj")
			recorder := &fakeUsageRecorder{}
			svc.UseUsageRecorder(recorder)
			_, _, _ = svc.Execute(test.ctx, "s1", token, test.action, test.args)
			if len(recorder.calls) != 1 {
				t.Fatalf("recorded %d times, want once", len(recorder.calls))
			}
			got := recorder.calls[0]
			if got.mode != test.mode || len(got.counters) != len(test.want) {
				t.Fatalf("recorded %s %v, want %s %v", got.mode, got.counters, test.mode, test.want)
			}
			for name, n := range test.want {
				if got.counters[name] != n {
					t.Fatalf("recorded %v, want %v", got.counters, test.want)
				}
			}
		})
	}
}

func TestUsageSkipsUnauthorizedAndUnsupportedCommands(t *testing.T) {
	svc, _, token := newRunTestService(t, &usageRuntime{}, "proj")
	recorder := &fakeUsageRecorder{}
	svc.UseUsageRecorder(recorder)
	_, _, _ = svc.Execute(context.Background(), "s1", "wrong", "snapshot", nil)
	_, _, _ = svc.Execute(context.Background(), "s1", token, "made-up-action", nil)
	if len(recorder.calls) != 0 {
		t.Fatalf("recorded %v, want nothing", recorder.calls)
	}
}

func TestUsageCountersAreAllowlistedNames(t *testing.T) {
	names := map[string]bool{}
	for _, name := range UsageCounterNames() {
		names[name] = true
	}
	for _, group := range usageErrorGroups {
		if !names[group] {
			t.Fatalf("error group %q missing from UsageCounterNames", group)
		}
	}
	for _, d := range []time.Duration{0, 2 * time.Second, 10 * time.Second, time.Minute, 3 * time.Minute} {
		if !names[usageDurationBucket(d)] {
			t.Fatalf("bucket %q missing", usageDurationBucket(d))
		}
	}
}

func TestUsageCountsRunApprovalChecks(t *testing.T) {
	svc, _, _ := newRunTestService(t, &usageRuntime{}, "proj")
	svc.approvalsDisabled = true
	recorder := &fakeUsageRecorder{}
	svc.UseUsageRecorder(recorder)
	for _, category := range []string{"dom", "script", "bogus"} {
		_, _ = svc.HandleRuntimeApprovalCheck(context.Background(), browserruntime.ApprovalCheckRequest{SessionID: "s1", Category: category})
	}
	if len(recorder.calls) != 2 || recorder.calls[0].counters["checks_dom"] != 1 || recorder.calls[1].counters["checks_script"] != 1 {
		t.Fatalf("recorded %v, want one dom and one script check", recorder.calls)
	}
}

func TestUsageErrorGroupMapping(t *testing.T) {
	for code, want := range map[string]string{
		"BROWSER_ENGINE_UNAVAILABLE":  "error_engine_unavailable",
		"ReplTimeoutError":            "error_timeout",
		"REPL_MEMORY_LIMIT":           "error_script",
		"REPL_WORKER_CRASHED":         "error_sandbox",
		"APPROVAL_DENIED":             "error_approval_denied",
		"APPROVAL_TIMEOUT":            "error_approval_timeout",
		"STALE_REFERENCE":             "error_element",
		"BROWSER_URL_FORBIDDEN":       "error_navigation",
		"BROWSER_RUNTIME_UNAVAILABLE": "error_target",
		"BROWSER_SECRET_ON_SCREEN":    "error_secret",
		"BROWSER_COMMAND_CANCELED":    "error_cancelled",
		"INVALID_ARGUMENT":            "error_invalid_argument",
		"":                            "error_other",
		"https://private.example/x":   "error_other",
	} {
		if got := usageErrorGroup(code); got != want {
			t.Errorf("usageErrorGroup(%q) = %q, want %q", code, got, want)
		}
	}
}

func TestUsageFoldsRunStatsIntoGroupsAndHidesThem(t *testing.T) {
	value := map[string]interface{}{
		"ok": true,
		"stats": map[string]interface{}{
			"calls": map[string]interface{}{
				"page.goto": float64(2), "locator.click": float64(3), "page.setViewportSize": float64(1),
				"page.secretNewThing": float64(4), "snapshot": "bogus",
			},
			"failedCalls": map[string]interface{}{"locator.click": float64(1)},
		},
	}
	svc, _, token := newRunTestService(t, &usageRuntime{value: value}, "proj")
	recorder := &fakeUsageRecorder{}
	svc.UseUsageRecorder(recorder)
	result, _, err := svc.Execute(context.Background(), "s1", token, "run",
		map[string]interface{}{"title": "Check", "code": "await page.goto('https://example.com')", "timeoutMs": 5000})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := result.Value.(map[string]interface{})["stats"]; ok {
		t.Fatal("stats reached the caller")
	}
	got := recorder.calls[0].counters
	for name, want := range map[string]int64{
		"calls_navigate": 2, "calls_click": 3, "calls_emulate": 1, "calls_other": 4,
		"calls_total": 10, "failed_click": 1, "failed_calls_total": 1,
	} {
		if got[name] != want {
			t.Fatalf("%s = %d, want %d (all %v)", name, got[name], want, got)
		}
	}
	names := map[string]bool{}
	for _, name := range UsageCounterNames() {
		names[name] = true
	}
	for name := range got {
		if !names[name] {
			t.Fatalf("recorded %q, which is not a known counter", name)
		}
	}
}
