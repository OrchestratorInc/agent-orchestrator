package acp

import (
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Claude Code's own running/idle report becomes provider.state, so a cycle the
// agent starts without an ACP prompt still shows as work.
func TestClaudeSDKSessionStateBecomesProviderState(t *testing.T) {
	conv := &conversation{
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sessionID: "claude-session",
		events:    make(chan ports.ChatEvent, 8),
	}
	notify := func(params string) {
		t.Helper()
		if !conv.handleNotification(claudeSDKMessageMethod, []byte(params)) {
			t.Fatalf("%s was not handled", claudeSDKMessageMethod)
		}
	}

	notify(`{"sessionId":"claude-session","message":{"type":"system","subtype":"session_state_changed","state":"running"},"_meta":{"` +
		persistenthost.ACPEventIDMetaKey + `":"ev-1"}}`)
	notify(`{"sessionId":"claude-session","message":{"type":"system","subtype":"session_state_changed","state":"idle"}}`)
	// Ignored: an approval reports requires_action itself, other sessions and
	// other SDK messages say nothing about this conversation's work.
	notify(`{"sessionId":"claude-session","message":{"type":"system","subtype":"session_state_changed","state":"requires_action"}}`)
	notify(`{"sessionId":"other-session","message":{"type":"system","subtype":"session_state_changed","state":"running"}}`)
	notify(`{"sessionId":"claude-session","message":{"type":"assistant"}}`)

	want := []struct {
		status  domain.ThreadStatus
		eventID string
	}{{domain.ThreadStatusActive, "ev-1:0"}, {domain.ThreadStatusIdle, ""}}
	for _, w := range want {
		select {
		case event := <-conv.events:
			if event.Kind != ports.ChatEventProviderState || event.ThreadState == nil ||
				event.ThreadState.Status != w.status || event.ProviderEventID != w.eventID {
				t.Fatalf("event = %+v (state %+v), want provider.state %s with id %q", event, event.ThreadState, w.status, w.eventID)
			}
		default:
			t.Fatalf("missing provider.state %s", w.status)
		}
	}
	select {
	case event := <-conv.events:
		t.Fatalf("unexpected event %+v", event)
	default:
	}
}

func TestNativeIdleCompactionFollowsTheInitializeFlag(t *testing.T) {
	conv := &conversation{}
	if conv.NativeIdleCompaction() {
		t.Fatal("native idle compaction without the flag")
	}
	conv.handshake.AgentCapabilities.Meta = map[string]any{claudeIdleCompactionMetaKey: true}
	if !conv.NativeIdleCompaction() {
		t.Fatal("flag not read")
	}
}

func TestRateLimitKeepsTheLatestReport(t *testing.T) {
	conv := &conversation{}
	conv.trackClaudeRateLimit(map[string]any{"_claude/rateLimit": map[string]any{
		"status": "allowed_warning", "utilization": 0.4, "rateLimitType": "five_hour",
	}}, time.Now())
	got := conv.RateLimit()
	if got.Status != "allowed_warning" || got.Utilization == nil || *got.Utilization != 0.4 || got.SurpassedThreshold != nil {
		t.Fatalf("rate limit = %+v", got)
	}
	conv.trackClaudeRateLimit(map[string]any{"_claude/rateLimit": map[string]any{"status": "allowed"}}, time.Now())
	if got := conv.RateLimit(); got.Status != "allowed" || got.Utilization != nil {
		t.Fatalf("rate limit = %+v, want the newer report alone", got)
	}
}
