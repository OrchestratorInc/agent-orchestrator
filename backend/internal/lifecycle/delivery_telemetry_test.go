package lifecycle

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// deliveryStore adds the waiting-input counter and the recorder's read surface
// to the lifecycle fake.
type deliveryStore struct {
	*fakeStore
	waits   map[domain.SessionID]int64
	claimMu sync.Mutex
	claimed map[domain.SessionID]bool
}

func (d *deliveryStore) IncrementSessionWaitingInputCount(_ context.Context, id domain.SessionID) error {
	d.waits[id]++
	return nil
}
func (d *deliveryStore) GetSessionTelemetry(_ context.Context, id domain.SessionID) (domain.SessionTelemetryFacts, error) {
	return domain.SessionTelemetryFacts{CreatedBy: domain.SessionCreatedByUser, WaitingInputCount: d.waits[id]}, nil
}
func (*deliveryStore) ListReportsBySession(context.Context, domain.SessionID) ([]domain.ReportRecord, error) {
	return nil, nil
}
func (*deliveryStore) UsageProjectID(context.Context, string, string) (string, error) {
	return "", nil
}
func (d *deliveryStore) ClaimSessionEndTelemetry(_ context.Context, id domain.SessionID) (bool, error) {
	d.claimMu.Lock()
	defer d.claimMu.Unlock()
	if d.claimed == nil {
		d.claimed = map[domain.SessionID]bool{}
	}
	if d.claimed[id] {
		return false, nil
	}
	d.claimed[id] = true
	return true, nil
}

func newDeliveryManager() (*Manager, *deliveryStore, *telemetrySink) {
	st := &deliveryStore{fakeStore: newFakeStore(), waits: map[domain.SessionID]int64{}}
	sink := &telemetrySink{}
	m := New(st, nil, WithTelemetry(sink), WithDeliveryTelemetry(deliverytelemetry.New(sink, st)))
	return m, st, sink
}

func endedEvents(sink *telemetrySink) []ports.TelemetryEvent {
	var out []ports.TelemetryEvent
	for _, ev := range sink.events {
		if ev.Name == "ao.sessions.ended" {
			out = append(out, ev)
		}
	}
	return out
}

func TestWaitingInputEntriesAreCountedForSessionEnded(t *testing.T) {
	m, st, sink := newDeliveryManager()
	now := time.Unix(100, 0).UTC()
	m.clock = func() time.Time { return now }
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}}

	for _, state := range []domain.ActivityState{domain.ActivityWaitingInput, domain.ActivityActive, domain.ActivityWaitingInput, domain.ActivityBlocked, domain.ActivityActive} {
		now = now.Add(time.Second)
		if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: state, Timestamp: now}); err != nil {
			t.Fatal(err)
		}
	}
	// waiting -> blocked stays inside the needs-input family: two pauses, not three.
	if got := st.waits["mer-1"]; got != 2 {
		t.Fatalf("waiting_input_count = %d, want 2 (events %#v)", got, sink.events)
	}
}

func TestRuntimeDeathReportsFailedSessionOnce(t *testing.T) {
	m, st, sink := newDeliveryManager()
	rec := working("mer-1")
	rec.Kind = domain.KindWorker
	rec.Harness = domain.HarnessCodex
	rec.CreatedAt = time.Now().Add(-time.Hour)
	rec.Activity.LastActivityAt = time.Now().Add(-2 * time.Minute)
	st.sessions["mer-1"] = rec
	st.waits["mer-1"] = 1

	for i := 0; i < 2; i++ {
		if err := m.ApplyRuntimeObservation(ctx, "mer-1", ports.RuntimeFacts{Runtime: ports.ProbeDead, Workload: ports.ProbeFailed}); err != nil {
			t.Fatal(err)
		}
	}
	ended := endedEvents(sink)
	if len(ended) != 1 {
		t.Fatalf("ended events = %d, want 1", len(ended))
	}
	p := ended[0].Payload
	if p["outcome"] != "failed" || p["harness"] != "codex" || p["waiting_input_count"] != int64(1) || p["created_by"] != "user" {
		t.Fatalf("payload = %#v", p)
	}
}

func TestTrackerCloseReportsCompletedSession(t *testing.T) {
	m, st, sink := newDeliveryManager()
	st.sessions["mer-1"] = working("mer-1")
	o := ports.TrackerObservation{Fetched: true, Issue: ports.TrackerIssueObservation{State: domain.IssueDone}}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	if err := m.ApplyTrackerFacts(ctx, "mer-1", o); err != nil {
		t.Fatal(err)
	}
	ended := endedEvents(sink)
	if len(ended) != 1 || ended[0].Payload["outcome"] != "completed" {
		t.Fatalf("ended = %#v, want one completed", ended)
	}
}

// terminateThenFail is a completion terminator whose kill commits termination
// and then fails in cleanup.
type terminateThenFail struct {
	st        *deliveryStore
	terminate bool
}

func (k terminateThenFail) Kill(_ context.Context, id domain.SessionID) (bool, error) {
	if k.terminate {
		rec := k.st.sessions[id]
		rec.IsTerminated = true
		k.st.sessions[id] = rec
	}
	return false, errors.New("cleanup failed")
}

func TestMergeTeardownReportsEndWhenCleanupFailsAfterTermination(t *testing.T) {
	for _, terminate := range []bool{true, false} {
		m, st, sink := newDeliveryManager()
		rec := exited("mer-1")
		rec.Kind = domain.KindWorker
		st.sessions["mer-1"] = rec
		m.SetCompletionTerminator(terminateThenFail{st: st, terminate: terminate})

		if err := m.terminateCompletedSession(ctx, "mer-1"); err == nil {
			t.Fatal("teardown error was swallowed")
		}
		ended := endedEvents(sink)
		if !terminate {
			if len(ended) != 0 {
				t.Fatalf("session that survived teardown reported ended: %#v", ended)
			}
			continue
		}
		if len(ended) != 1 || ended[0].Payload["outcome"] != "pr_opened" {
			t.Fatalf("ended = %#v, want one pr_opened outcome", ended)
		}
		// The poller retries a failed teardown; the end is reported only once.
		_ = m.terminateCompletedSession(ctx, "mer-1")
		if got := len(endedEvents(sink)); got != 1 {
			t.Fatalf("ended events after retry = %d, want 1", got)
		}
	}
}

func firstOutputEvents(sink *telemetrySink) []ports.TelemetryEvent {
	var out []ports.TelemetryEvent
	for _, ev := range sink.events {
		if ev.Name == "ao.sessions.first_output" {
			out = append(out, ev)
		}
	}
	return out
}

// A terminal agent's first output is its first tool step, permission dialog
// or finished turn. The prompt it was handed and its own start are not output.
func TestTerminalHookOutputTimesTheFirstOutput(t *testing.T) {
	for _, tc := range []struct {
		event  string
		state  domain.ActivityState
		output bool
	}{
		{"user-prompt-submit", domain.ActivityActive, false},
		{"session-start", domain.ActivityIdle, false},
		{"terminal-active", domain.ActivityActive, false},
		{"stop-failure", domain.ActivityIdle, false},
		{"pre-tool-use", domain.ActivityActive, true},
		{"permission-request", domain.ActivityBlocked, true},
		{"stop", domain.ActivityIdle, true},
	} {
		t.Run(tc.event, func(t *testing.T) {
			m, st, sink := newDeliveryManager()
			now := time.Unix(100, 0).UTC()
			m.clock = func() time.Time { return now }
			st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Mode: domain.SessionModeTUI, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}}
			m.DeliveryTelemetry().SpawnAccepted(st.sessions["mer-1"], deliverytelemetry.FirstOutputFacts{Kind: "worker", Harness: "claude-code", Mode: "terminal"}, 0)
			if err := m.ApplyActivitySignal(ctx, "mer-1", ports.ActivitySignal{Valid: true, State: tc.state, Timestamp: now.Add(time.Second), Event: tc.event}); err != nil {
				t.Fatal(err)
			}
			if got := len(firstOutputEvents(sink)); got != map[bool]int{true: 1, false: 0}[tc.output] {
				t.Fatalf("first output events after %s = %d", tc.event, got)
			}
		})
	}
}

// A subagent's tool step and a Chat session's hook-shaped signal do not count:
// a Chat session reports through its controller (RecordAgentOutput).
func TestFirstOutputIgnoresSubagentsAndChatHooks(t *testing.T) {
	m, st, sink := newDeliveryManager()
	now := time.Unix(100, 0).UTC()
	m.clock = func() time.Time { return now }
	st.sessions["tui"] = domain.SessionRecord{ID: "tui", Mode: domain.SessionModeTUI, Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}}
	st.sessions["chat"] = domain.SessionRecord{ID: "chat", Mode: domain.SessionModeChat, Activity: domain.Activity{State: domain.ActivityActive, LastActivityAt: now}}
	m.DeliveryTelemetry().SpawnAccepted(st.sessions["tui"], deliverytelemetry.FirstOutputFacts{Kind: "standalone"}, 0)
	m.DeliveryTelemetry().SpawnAccepted(st.sessions["chat"], deliverytelemetry.FirstOutputFacts{Kind: "standalone"}, 0)
	_ = m.ApplyActivitySignal(ctx, "tui", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Timestamp: now, Event: "pre-tool-use", SubagentID: "child-1", ToolUseID: "t1"})
	_ = m.ApplyActivitySignal(ctx, "chat", ports.ActivitySignal{Valid: true, State: domain.ActivityActive, Timestamp: now, Event: "pre-tool-use"})
	if got := firstOutputEvents(sink); len(got) != 0 {
		t.Fatalf("first output reported: %+v", got)
	}
	m.RecordAgentOutput("chat")
	if got := firstOutputEvents(sink); len(got) != 1 || *got[0].SessionID != "chat" {
		t.Fatalf("chat first output = %+v, want one for chat", got)
	}
}
