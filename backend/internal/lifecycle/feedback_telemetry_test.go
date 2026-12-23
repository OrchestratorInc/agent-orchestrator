package lifecycle

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// lockedSink is a telemetry sink safe for the background pickup report.
type lockedSink struct {
	mu     sync.Mutex
	events []ports.TelemetryEvent
}

func (s *lockedSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, ev)
}

func (*lockedSink) Close(context.Context) error { return nil }

func (s *lockedSink) named(name string) []ports.TelemetryEvent {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []ports.TelemetryEvent
	for _, ev := range s.events {
		if ev.Name == name {
			out = append(out, ev)
		}
	}
	return out
}

// idMessenger records the client message id each send carried.
type idMessenger struct {
	fakeMessenger
	clientIDs []string
}

func (m *idMessenger) Send(ctx context.Context, id domain.SessionID, msg string) error {
	m.clientIDs = append(m.clientIDs, ports.ClientMessageIDFromContext(ctx))
	return m.fakeMessenger.Send(ctx, id, msg)
}

func newFeedbackManager(t *testing.T) (*Manager, *deliveryStore, *idMessenger, *lockedSink, *time.Time) {
	t.Helper()
	st := &deliveryStore{fakeStore: newFakeStore(), waits: map[domain.SessionID]int64{}}
	msg := &idMessenger{}
	sink := &lockedSink{}
	m := New(st, msg, WithDeliveryTelemetry(deliverytelemetry.New(sink, st)))
	now := time.Date(2026, 12, 10, 8, 0, 0, 0, time.UTC)
	m.clock = func() time.Time { return now }
	return m, st, msg, sink, &now
}

func failedCI(checkDone, observed time.Time, trigger string) ports.SCMObservation {
	return ports.SCMObservation{
		Fetched:    true,
		ObservedAt: observed,
		Trigger:    trigger,
		PR:         ports.SCMPRObservation{URL: "pr1", HeadSHA: "c1"},
		CI: ports.SCMCIObservation{
			Summary: string(domain.CIFailing),
			FailedChecks: []ports.SCMCheckObservation{{
				Name: "build", Status: string(domain.PRCheckFailed), CompletedAt: checkDone,
			}},
		},
	}
}

func TestCIFailureDeliveryReportsWhereTheTimeWent(t *testing.T) {
	m, st, msg, sink, now := newFeedbackManager(t)
	rec := working("mer-1")
	rec.Harness = domain.HarnessCodex
	st.sessions["mer-1"] = rec
	checkDone := *now
	*now = checkDone.Add(41 * time.Second)

	if err := m.ApplySCMObservation(ctx, "mer-1", failedCI(checkDone, checkDone.Add(40*time.Second), ports.SCMTriggerTick)); err != nil {
		t.Fatal(err)
	}
	// A CI nudge is a PR reaction, so it carries the pr-nudge id that names
	// its reaction key; the pickup report is keyed by that same id.
	if len(msg.msgs) != 1 || !strings.HasPrefix(msg.clientIDs[0], domain.PRNudgeClientIDPrefix) {
		t.Fatalf("want one CI nudge carrying a pr-nudge client id, got %v %v", msg.msgs, msg.clientIDs)
	}
	got := sink.named("ao.pr_feedback.delivered")
	if len(got) != 1 {
		t.Fatalf("delivered events = %d, want 1", len(got))
	}
	p := got[0].Payload
	want := map[string]any{
		"feedback_kind": "ci_failed", "harness": "codex", "mode": "tui", "trigger": "tick",
		"event_to_delivered_ms": int64(41000), "event_to_observed_ms": int64(40000), "observed_to_sent_ms": int64(1000),
	}
	for k, v := range want {
		if p[k] != v {
			t.Fatalf("%s = %#v, want %#v (payload %#v)", k, p[k], v, p)
		}
	}
	if _, held := p["held_ms"]; held {
		t.Fatalf("an unheld nudge reported held_ms: %#v", p)
	}
}

func TestNudgeHeldWhileWaitingOnTheUserReportsTheHold(t *testing.T) {
	m, st, msg, sink, now := newFeedbackManager(t)
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityWaitingInput
	st.sessions["mer-1"] = rec
	checkDone := *now
	firstSeen := checkDone.Add(30 * time.Second)

	*now = firstSeen
	if err := m.ApplySCMObservation(ctx, "mer-1", failedCI(checkDone, firstSeen, ports.SCMTriggerTick)); err != nil {
		t.Fatal(err)
	}
	if len(msg.msgs) != 0 {
		t.Fatalf("a session waiting on the user got a CI nudge: %v", msg.msgs)
	}

	rec.Activity.State = domain.ActivityActive
	st.sessions["mer-1"] = rec
	*now = firstSeen.Add(5 * time.Minute)
	if err := m.ApplySCMObservation(ctx, "mer-1", failedCI(checkDone, now.Add(-time.Second), ports.SCMTriggerTick)); err != nil {
		t.Fatal(err)
	}
	got := sink.named("ao.pr_feedback.delivered")
	if len(msg.msgs) != 1 || len(got) != 1 {
		t.Fatalf("want one nudge and one event once the agent resumed, got %v and %d events", msg.msgs, len(got))
	}
	p := got[0].Payload
	if p["held_ms"] != int64(300000) || p["hold_reason"] != "waiting_input" {
		t.Fatalf("hold = %#v / %#v, want 300000 / waiting_input", p["held_ms"], p["hold_reason"])
	}
	// The first observation, not the one that finally delivered, bounds polling lag.
	if p["event_to_observed_ms"] != int64(30000) {
		t.Fatalf("event_to_observed_ms = %#v, want 30000", p["event_to_observed_ms"])
	}
}

func TestChatPickupIsReportedWhenTheTurnIsDispatched(t *testing.T) {
	m, st, msg, sink, now := newFeedbackManager(t)
	rec := working("mer-1")
	rec.Mode = domain.SessionModeChat
	st.sessions["mer-1"] = rec

	if err := m.ApplySCMObservation(ctx, "mer-1", failedCI(*now, *now, ports.SCMTriggerTick)); err != nil {
		t.Fatal(err)
	}
	if len(msg.clientIDs) != 1 || msg.clientIDs[0] == "" {
		t.Fatalf("Chat CI nudge carried no client id: %v", msg.clientIDs)
	}
	*now = now.Add(7 * time.Second)
	m.ChatTurnsDispatched("mer-1", []string{"someone-else", msg.clientIDs[0]})
	m.ChatTurnsDispatched("mer-1", []string{msg.clientIDs[0]}) // reported once

	deadline := time.Now().Add(2 * time.Second)
	for len(sink.named("ao.pr_feedback.picked_up")) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	got := sink.named("ao.pr_feedback.picked_up")
	if len(got) != 1 || got[0].Payload["pickup_ms"] != int64(7000) || got[0].Payload["feedback_kind"] != "ci_failed" {
		t.Fatalf("picked_up = %#v, want one ci_failed with pickup_ms 7000", got)
	}
}

// A hold ends with its condition: a conflict that clears and comes back later
// with the same signature is a new episode, not one long hold.
func TestClearedConditionDropsItsHold(t *testing.T) {
	m, st, msg, sink, now := newFeedbackManager(t)
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityWaitingInput // urgent nudge refused: no harness gate
	st.sessions["mer-1"] = rec
	conflict := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}

	if err := m.ApplyPRObservation(ctx, "mer-1", conflict); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(time.Minute)
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(time.Hour)
	rec.Activity.State = domain.ActivityActive
	st.sessions["mer-1"] = rec
	if err := m.ApplyPRObservation(ctx, "mer-1", conflict); err != nil {
		t.Fatal(err)
	}
	got := sink.named("ao.pr_feedback.delivered")
	if len(msg.msgs) != 1 || len(got) != 1 {
		t.Fatalf("want one merge-conflict nudge and event, got %v and %d events", msg.msgs, len(got))
	}
	if held, ok := got[0].Payload["held_ms"]; ok {
		t.Fatalf("second conflict episode reported the first one's hold: held_ms=%v", held)
	}
}

// Chat drops a message whose client id it already holds, so a re-armed merge
// conflict must not reuse the first episode's id.
func TestEverySCMSendGetsAFreshClientID(t *testing.T) {
	m, st, msg, _, _ := newFeedbackManager(t)
	st.sessions["mer-1"] = working("mer-1")
	conflict := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}
	for _, o := range []ports.PRObservation{conflict, {Fetched: true, URL: "pr1", Mergeability: domain.MergeMergeable}, conflict} {
		if err := m.ApplyPRObservation(ctx, "mer-1", o); err != nil {
			t.Fatal(err)
		}
	}
	if len(msg.clientIDs) != 2 || msg.clientIDs[0] == msg.clientIDs[1] {
		t.Fatalf("want two conflict sends with distinct client ids, got %v", msg.clientIDs)
	}
}

// GitHub reports UNKNOWN while it recomputes mergeability; that does not end a
// conflict, so its hold survives.
func TestUnknownMergeabilityKeepsTheConflictHold(t *testing.T) {
	m, st, msg, sink, now := newFeedbackManager(t)
	rec := working("mer-1")
	rec.Activity.State = domain.ActivityWaitingInput
	st.sessions["mer-1"] = rec
	conflict := ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeConflicting}

	if err := m.ApplyPRObservation(ctx, "mer-1", conflict); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(time.Minute)
	if err := m.ApplyPRObservation(ctx, "mer-1", ports.PRObservation{Fetched: true, URL: "pr1", Mergeability: domain.MergeUnknown}); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(time.Minute)
	rec.Activity.State = domain.ActivityActive
	st.sessions["mer-1"] = rec
	if err := m.ApplyPRObservation(ctx, "mer-1", conflict); err != nil {
		t.Fatal(err)
	}
	got := sink.named("ao.pr_feedback.delivered")
	if len(msg.msgs) != 1 || len(got) != 1 || got[0].Payload["held_ms"] != int64(120000) {
		t.Fatalf("want one delivery holding 120000ms, got msgs %v events %#v", msg.msgs, got)
	}
}
