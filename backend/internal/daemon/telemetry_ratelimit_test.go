package daemon

import (
	"context"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type countingSink struct{ byName map[string]int }

func (s *countingSink) Emit(_ context.Context, ev ports.TelemetryEvent) { s.byName[ev.Name]++ }
func (s *countingSink) Close(context.Context) error                     { return nil }

// A notification burst must not drop sends: each dropped one leaves an open
// with no matching send. Other names keep their caps.
func TestNotificationSendsAreNotRateCapped(t *testing.T) {
	sink := &countingSink{byName: map[string]int{}}
	limited := newRateLimitedRemote(sink)
	now := time.Now().UTC()
	for range 500 {
		limited.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.notifications.sent", OccurredAt: now})
		limited.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.notifications.opened", OccurredAt: now})
	}
	if got := sink.byName["ao.notifications.sent"]; got != 500 {
		t.Fatalf("ao.notifications.sent exported %d of 500", got)
	}
	if got := sink.byName["ao.notifications.opened"]; got >= 500 {
		t.Fatalf("other names must stay capped, exported %d", got)
	}
}

// One artifact registration sends an event per content category and size
// band at once, so the minute cap must not drop part of a batch. The day cap
// still bounds a runaway.
func TestArtifactRegistrationsSkipOnlyTheMinuteCap(t *testing.T) {
	sink := &countingSink{byName: map[string]int{}}
	limited := newRateLimitedRemote(sink)
	now := time.Now().UTC()
	for range 12 {
		limited.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.artifacts.registered", OccurredAt: now})
	}
	if got := sink.byName["ao.artifacts.registered"]; got != 12 {
		t.Fatalf("a batch of 12 categories exported %d", got)
	}
	for range 300 {
		limited.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.artifacts.registered", OccurredAt: now})
	}
	if got := sink.byName["ao.artifacts.registered"]; got != 200 {
		t.Fatalf("the day cap must stay, exported %d", got)
	}
}
