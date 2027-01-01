package failuretelemetry

import (
	"context"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type captureSink struct {
	mu     sync.Mutex
	events []ports.TelemetryEvent
}

func (s *captureSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, ev)
}

func (s *captureSink) Close(context.Context) error { return nil }

func installCapture(t *testing.T) (*captureSink, *time.Time) {
	t.Helper()
	sink, now, _ := installCaptureSuppressible(t)
	return sink, now
}

func installCaptureSuppressible(t *testing.T) (*captureSink, *time.Time, *bool) {
	t.Helper()
	sink := &captureSink{}
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	suppressed := false
	restore := install(sink, func() bool { return suppressed }, func() time.Time { return now })
	t.Cleanup(restore)
	return sink, &now, &suppressed
}

func TestEventsCarryOnlyClosedVocabularyValues(t *testing.T) {
	sink, _ := installCapture(t)
	secret := errors.New("open /Users/alice/secret-project: token sk-abc")
	ChatFault(context.Background(), domain.AgentHarness("my-private-agent"), "made_up_op", "made_up_reason", secret)
	ACP(domain.HarnessCodex, "session_load", -32603, "", errors.Errorf("load: %w", ports.ErrChatHistoryLoadFailed))
	ACP(domain.HarnessOpenCodeV2, "session_prompt", -32603, "provider.transport", secret)
	ACP(domain.HarnessOpenCodeV2, "session_prompt", -32603, "sk-abc at /Users/alice", secret)
	ACP(domain.HarnessCodex, "session_prompt", -32603, "sk-abc", secret)
	ACPStop(domain.HarnessCodex, "session_prompt", "refusal")
	ACPStop(domain.HarnessCodex, "session_prompt", "made up reason")
	Login("codex", "sk-abc def", "failed", false)
	Check(domain.HarnessClaudeCode, "auth", domain.AgentReadinessReasonAuthCheckTimeout)
	Models(domain.HarnessCodex, "", context.DeadlineExceeded, true, false)
	DefaultAccount(domain.HarnessClaudeCode, "account user@example.com", false)
	DefaultAccount(domain.HarnessClaudeCode, "another_login", true)

	want := []struct {
		name    string
		payload map[string]any
	}{
		{ChatTurnFailed, map[string]any{"harness": "other", "operation": "other", "reason": "other", "error_code": "unknown"}},
		{ACPFailed, map[string]any{"harness": "codex", "stage": "session_load", "error_code": "history_load_failed", "rpc_code": -32603}},
		{ACPFailed, map[string]any{"harness": "opencode-v2", "stage": "session_prompt", "error_code": "unknown", "rpc_code": -32603, "provider_error": "provider.transport"}},
		{ACPFailed, map[string]any{"harness": "opencode-v2", "stage": "session_prompt", "error_code": "unknown", "rpc_code": -32603, "provider_error": "other"}},
		{ACPFailed, map[string]any{"harness": "codex", "stage": "session_prompt", "error_code": "unknown", "rpc_code": -32603}},
		{ACPFailed, map[string]any{"harness": "codex", "stage": "session_prompt", "error_code": "stop_refusal"}},
		{ACPFailed, map[string]any{"harness": "codex", "stage": "session_prompt", "error_code": "stop_other"}},
		{LoginFailed, map[string]any{"harness": "codex", "method": "other", "outcome": "failed", "account": false}},
		{CheckFailed, map[string]any{"harness": "claude-code", "check": "auth", "error_code": domain.AgentReadinessReasonAuthCheckTimeout}},
		{ModelsFailed, map[string]any{"harness": "codex", "error_code": "timeout", "stale_fallback": true, "explicit_refresh": false}},
		{DefaultAccountUnusable, map[string]any{"harness": "claude-code", "reason": "another_login", "fallback": true}},
	}
	if len(sink.events) != len(want) {
		t.Fatalf("got %d events, want %d", len(sink.events), len(want))
	}
	for i, ev := range sink.events {
		if ev.Name != want[i].name || !reflect.DeepEqual(ev.Payload, want[i].payload) {
			t.Errorf("event %d = %s %v, want %s %v", i, ev.Name, ev.Payload, want[i].name, want[i].payload)
		}
	}
}

func TestExpectedOutcomesAreNotFailures(t *testing.T) {
	sink, _ := installCapture(t)
	Login("codex", "browser", "cancelled", false)
	Login("codex", "browser", "succeeded", false)
	Check(domain.HarnessCodex, "auth", domain.AgentReadinessReasonUnauthorized)
	ACP(domain.HarnessCodex, "initialize", 0, "", context.Canceled)
	Models(domain.HarnessCodex, "", context.Canceled, false, false)
	if len(sink.events) != 0 {
		t.Fatalf("expected no events, got %v", sink.events)
	}
}

func TestSameFailureIsSentOncePerWindow(t *testing.T) {
	sink, now := installCapture(t)
	for range 3 {
		Check(domain.HarnessCodex, "install", domain.AgentReadinessReasonInstallCheckFailed)
	}
	Check(domain.HarnessGemini, "install", domain.AgentReadinessReasonInstallCheckFailed)
	if len(sink.events) != 2 {
		t.Fatalf("got %d events within the window, want 2", len(sink.events))
	}
	*now = now.Add(dedupeWindow)
	Check(domain.HarnessCodex, "install", domain.AgentReadinessReasonInstallCheckFailed)
	if len(sink.events) != 2 {
		t.Fatalf("got %d events within the check window, want 2", len(sink.events))
	}
	*now = now.Add(checkDedupeWindow)
	Check(domain.HarnessCodex, "install", domain.AgentReadinessReasonInstallCheckFailed)
	if len(sink.events) != 3 {
		t.Fatalf("got %d events after the window, want 3", len(sink.events))
	}
}

func TestOptedOutFailuresDoNotStartTheDedupeWindow(t *testing.T) {
	sink, _, suppressed := installCaptureSuppressible(t)
	*suppressed = true
	Check(domain.HarnessCodex, "install", domain.AgentReadinessReasonInstallCheckFailed)
	if DefaultAccount(domain.HarnessCodex, "signed_out", false) != true ||
		DefaultAccount(domain.HarnessCodex, "signed_out", false) != false {
		t.Fatal("an opted-out repeat within the window must report not sent")
	}
	*suppressed = false
	Check(domain.HarnessCodex, "install", domain.AgentReadinessReasonInstallCheckFailed)
	Check(domain.HarnessCodex, "install", domain.AgentReadinessReasonInstallCheckFailed)
	if len(sink.events) != 3 {
		t.Fatalf("got %d events, want two opted-out ones plus one after opting in", len(sink.events))
	}
}
