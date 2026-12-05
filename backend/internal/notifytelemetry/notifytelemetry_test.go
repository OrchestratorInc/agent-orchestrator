package notifytelemetry

import (
	"context"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type sink struct{ events []ports.TelemetryEvent }

func (s *sink) Emit(_ context.Context, ev ports.TelemetryEvent) { s.events = append(s.events, ev) }
func (s *sink) Close(context.Context) error                     { return nil }

func TestHoldoutIsOffForEveryTypeByDefault(t *testing.T) {
	r := New(nil, 3, true)
	for _, typ := range []domain.NotificationType{
		domain.NotificationNeedsInput, domain.NotificationReadyToMerge, domain.NotificationPRMerged,
		domain.NotificationPRClosedUnmerged, domain.NotificationReviewCompleted,
		domain.NotificationReviewChangesRequested, domain.NotificationBrowserApproval,
	} {
		if r.HeldOut(typ) {
			t.Fatalf("%s is held out by default", typ)
		}
	}
}

func TestHoldoutRange(t *testing.T) {
	on := map[domain.NotificationType]bool{domain.NotificationNeedsInput: true}
	cases := []struct {
		cohort    int
		hasCohort bool
		typ       domain.NotificationType
		want      bool
	}{
		{0, true, domain.NotificationNeedsInput, true},
		{9, true, domain.NotificationNeedsInput, true},
		{10, true, domain.NotificationNeedsInput, false},
		{5, false, domain.NotificationNeedsInput, false},
		{5, true, domain.NotificationPRMerged, false},
	}
	for _, c := range cases {
		if got := heldOut(on, c.typ, c.cohort, c.hasCohort); got != c.want {
			t.Errorf("heldOut(%s, %d, %v) = %v, want %v", c.typ, c.cohort, c.hasCohort, got, c.want)
		}
	}
}

func TestSentPayloadCarriesOnlyHashedID(t *testing.T) {
	s := &sink{}
	New(s, 42, true).Sent(context.Background(), domain.NotificationRecord{
		ID: "ntf_1", Type: domain.NotificationNeedsInput, Title: "secret title", Body: "secret body", SessionID: "sess_1",
	}, ChannelInApp, false)
	if len(s.events) != 1 {
		t.Fatalf("events = %d", len(s.events))
	}
	ev := s.events[0]
	want := map[string]any{
		"type": "needs_input", "channel": "in_app", "held_out": false,
		// sha256("ntf_1"), the same hash the desktop and phone send.
		"notification_id_hash": "70a8ef0b19bf42bbf38c366410f5effd688c1b7af484a54ea55e1d5bbf2aefad",
	}
	if len(ev.Payload) != len(want) {
		t.Fatalf("payload = %+v", ev.Payload)
	}
	for k, v := range want {
		if ev.Payload[k] != v {
			t.Errorf("%s = %#v, want %#v", k, ev.Payload[k], v)
		}
	}
	if ev.SessionID != nil {
		t.Fatal("no session id rides the event")
	}
}

func TestSentIgnoresUnknownTypeAndNilRecorder(t *testing.T) {
	s := &sink{}
	New(s, 0, false).Sent(context.Background(), domain.NotificationRecord{ID: "n", Type: "bogus"}, ChannelInApp, false)
	var nilRec *Recorder
	nilRec.Sent(context.Background(), domain.NotificationRecord{ID: "n", Type: domain.NotificationPRMerged}, ChannelInApp, false)
	if len(s.events) != 0 {
		t.Fatalf("events = %+v", s.events)
	}
}
