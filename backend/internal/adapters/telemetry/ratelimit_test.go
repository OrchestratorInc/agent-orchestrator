package telemetry

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type recordingSink struct {
	events []ports.TelemetryEvent
}

func (s *recordingSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.events = append(s.events, ev)
}

func (s *recordingSink) Close(context.Context) error { return nil }

func TestRateLimitedSinkCapsBurstPerMinute(t *testing.T) {
	rec := &recordingSink{}
	s := NewRateLimitedSink(rec, nil)
	ctx := context.Background()
	now := time.Now()

	for i := 0; i < eventsPerNamePerMinute+10; i++ {
		s.Emit(ctx, ports.TelemetryEvent{Name: "ao.http.5xx", OccurredAt: now})
	}
	if len(rec.events) != eventsPerNamePerMinute {
		t.Fatalf("events forwarded = %d, want %d", len(rec.events), eventsPerNamePerMinute)
	}
}

func TestRateLimitedSinkLetsPreSummarizedNamesExceedTheMinuteCap(t *testing.T) {
	rec := &recordingSink{}
	s := NewRateLimitedSink(rec, nil)
	s.SkipMinuteWindow("ao.usage.cli_usage_errors")
	now := time.Now()
	for i := 0; i < 20; i++ {
		s.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.usage.cli_usage_errors", OccurredAt: now})
	}
	if len(rec.events) != 20 {
		t.Fatalf("events forwarded = %d, want 20", len(rec.events))
	}
	for i := 0; i < eventsPerNamePerMinute+3; i++ {
		s.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.http.5xx", OccurredAt: now})
	}
	httpCount := 0
	for _, ev := range rec.events {
		if ev.Name == "ao.http.5xx" {
			httpCount++
		}
	}
	if httpCount != eventsPerNamePerMinute {
		t.Fatalf("http events = %d, want %d", httpCount, eventsPerNamePerMinute)
	}
}

func TestRateLimitedSinkKeepsDurableUsageSummariesBeyondGenericCaps(t *testing.T) {
	s := NewRateLimitedSink(&recordingSink{}, nil)
	s.SkipMinuteWindow("ao.usage.messages_sent")
	s.UseUsageDailyWindow("ao.usage.messages_sent")
	now := time.Now()
	for i := 0; i < eventsPerNamePerDay+10; i++ {
		if !s.reserve("ao.usage.messages_sent", now) {
			t.Fatalf("usage summary %d was dropped", i)
		}
	}
	if s.reserve("ao.http.5xx", now) == false {
		t.Fatal("ordinary event cap changed")
	}
	s.days["ao.usage.messages_sent"].count = eventsPerNamePerDayUsage
	if s.reserve("ao.usage.messages_sent", now) {
		t.Fatal("usage emergency cap did not apply")
	}
}

func TestRateLimitedSinkCapsTotalPerDayEvenWhenPacedUnderBurstLimit(t *testing.T) {
	s := NewRateLimitedSink(&recordingSink{}, nil)
	start := time.Now()

	// One reservation per (simulated) minute never trips the burst cap, but
	// the day cap must still bound the total once it's exhausted. Driving
	// reserve() directly with synthetic timestamps, rather than Emit (which
	// rate-limits by real wall-clock arrival time, not a caller-supplied
	// event timestamp), is what actually simulates pacing here.
	var forwarded int
	for i := 0; i < eventsPerNamePerDay+10; i++ {
		if s.reserve("ao.http.5xx", start) {
			forwarded++
		}
		start = start.Add(time.Minute)
	}
	if forwarded != eventsPerNamePerDay {
		t.Fatalf("events forwarded = %d, want %d", forwarded, eventsPerNamePerDay)
	}
}

func TestRateLimitedSinkGivesAggregatedNamesTheGenerousDailyTier(t *testing.T) {
	s := NewRateLimitedSink(&recordingSink{}, []string{"ao.http.5xx"})
	start := time.Now()

	// eventsPerNamePerDayAggregated (1500) exceeds the number of minutes in a
	// day (1440), so pacing one reservation per minute would let the 24-hour
	// window itself roll over and hand out a second, fresh budget before the
	// cap is ever reached - that would test the window reset, not the cap.
	// Pacing faster (30s) keeps the whole loop inside one 24-hour window so
	// the cap is what actually gets exercised.
	const step = 30 * time.Second
	var forwarded int
	for i := 0; i < eventsPerNamePerDayAggregated+10; i++ {
		if s.reserve("ao.http.5xx", start) {
			forwarded++
		}
		start = start.Add(step)
	}
	if forwarded != eventsPerNamePerDayAggregated {
		t.Fatalf("events forwarded = %d, want %d (aggregated tier)", forwarded, eventsPerNamePerDayAggregated)
	}
}

func TestRateLimitedSinkNonAggregatedNameKeepsStandardTierEvenWhenOthersAreAggregated(t *testing.T) {
	s := NewRateLimitedSink(&recordingSink{}, []string{"ao.http.5xx"})
	start := time.Now()

	var forwarded int
	for i := 0; i < eventsPerNamePerDay+10; i++ {
		if s.reserve("ao.daemon.started", start) {
			forwarded++
		}
		start = start.Add(time.Minute)
	}
	if forwarded != eventsPerNamePerDay {
		t.Fatalf("events forwarded = %d, want %d (standard tier for a non-aggregated name)", forwarded, eventsPerNamePerDay)
	}
}

func TestRateLimitedSinkTracksEventNamesIndependently(t *testing.T) {
	rec := &recordingSink{}
	s := NewRateLimitedSink(rec, nil)
	ctx := context.Background()
	now := time.Now()

	for i := 0; i < eventsPerNamePerMinute; i++ {
		s.Emit(ctx, ports.TelemetryEvent{Name: "ao.http.5xx", OccurredAt: now})
	}
	s.Emit(ctx, ports.TelemetryEvent{Name: "ao.daemon.panic", OccurredAt: now})

	var panics int
	for _, ev := range rec.events {
		if ev.Name == "ao.daemon.panic" {
			panics++
		}
	}
	if panics != 1 {
		t.Fatalf("ao.daemon.panic forwarded = %d, want 1 (independent window from ao.http.5xx)", panics)
	}
}

func TestRateLimitedSinkBurstWindowResetsAfterOneMinute(t *testing.T) {
	rec := &recordingSink{}
	s := NewRateLimitedSink(rec, nil)
	ctx := context.Background()
	now := time.Now()

	for i := 0; i < eventsPerNamePerMinute; i++ {
		s.Emit(ctx, ports.TelemetryEvent{Name: "ao.http.5xx", OccurredAt: now})
	}
	if !s.reserve("ao.http.5xx", now.Add(61*time.Second)) {
		t.Fatal("reserve should succeed once the one-minute burst window has elapsed")
	}
}

func TestRateLimitedSinkDayWindowResetsAfter24Hours(t *testing.T) {
	s := NewRateLimitedSink(&recordingSink{}, nil)
	start := time.Now()

	for i := 0; i < eventsPerNamePerDay; i++ {
		if !s.reserve("ao.http.5xx", start) {
			t.Fatalf("reserve unexpectedly failed at i=%d, before the daily ceiling should be reached", i)
		}
		start = start.Add(time.Minute)
	}
	if s.reserve("ao.http.5xx", start) {
		t.Fatal("reserve should fail once the daily ceiling is exhausted within the same day")
	}
	if !s.reserve("ao.http.5xx", start.Add(24*time.Hour)) {
		t.Fatal("reserve should succeed once the 24-hour day window has elapsed")
	}
}

func sessionEvent(name, session string) ports.TelemetryEvent {
	id := domain.SessionID(session)
	return ports.TelemetryEvent{Name: name, SessionID: &id, OccurredAt: time.Now()}
}

func TestRateLimitedSinkExportsABurstOfSessionSpawns(t *testing.T) {
	rec := &recordingSink{}
	s := NewRateLimitedSink(rec, nil)
	s.UseSessionLifecycle("ao.sessions.spawned")
	for i := 0; i < 50; i++ {
		s.Emit(context.Background(), sessionEvent("ao.sessions.spawned", fmt.Sprintf("ao-%d", i)))
	}
	if len(rec.events) != 50 {
		t.Fatalf("spawns exported in one minute = %d, want 50", len(rec.events))
	}
	// Other names keep the per-minute cap.
	for i := 0; i < eventsPerNamePerMinute+3; i++ {
		s.Emit(context.Background(), sessionEvent("ao.sessions.input_wait_started", fmt.Sprintf("ao-%d", i)))
	}
	if got := len(rec.events) - 50; got != eventsPerNamePerMinute {
		t.Fatalf("input waits exported = %d, want the minute cap %d", got, eventsPerNamePerMinute)
	}
}

func TestRateLimitedSinkDropsARepeatForTheSameSession(t *testing.T) {
	rec := &recordingSink{}
	s := NewRateLimitedSink(rec, nil)
	s.UseSessionLifecycle("ao.sessions.spawned", "ao.sessions.ended")
	s.Emit(context.Background(), sessionEvent("ao.sessions.spawned", "ao-1"))
	s.Emit(context.Background(), sessionEvent("ao.sessions.spawned", "ao-1"))
	// The same session's other lifecycle event is a different key.
	s.Emit(context.Background(), sessionEvent("ao.sessions.ended", "ao-1"))
	s.Emit(context.Background(), sessionEvent("ao.sessions.ended", "ao-1"))
	if len(rec.events) != 2 || rec.events[0].Name != "ao.sessions.spawned" || rec.events[1].Name != "ao.sessions.ended" {
		t.Fatalf("exported = %#v, want one spawned and one ended", rec.events)
	}
}

// A start failure that names no session cannot be deduplicated, so a retry
// loop keeps the per-minute cap; failures that name a session are counted
// once per session, in full.
func TestRateLimitedSinkSessionLessFailuresKeepTheMinuteCap(t *testing.T) {
	rec := &recordingSink{}
	s := NewRateLimitedSink(rec, nil)
	s.UseSessionLifecycle("ao.sessions.spawn_failed", "ao.sessions.spawn_cancelled")
	blank := domain.SessionID("")
	for i := 0; i < 50; i++ {
		s.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.sessions.spawn_failed", OccurredAt: time.Now()})
		// A blank session ID names no session either.
		s.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.sessions.spawn_cancelled", SessionID: &blank, OccurredAt: time.Now()})
	}
	if got := len(rec.events); got != 2*eventsPerNamePerMinute {
		t.Fatalf("session-less failures exported in a minute = %d, want %d per name", got, eventsPerNamePerMinute)
	}

	rec.events = nil
	for i := 0; i < 50; i++ {
		s.Emit(context.Background(), sessionEvent("ao.sessions.spawn_failed", fmt.Sprintf("retry-%d", i)))
	}
	if got := len(rec.events); got != 50 {
		t.Fatalf("failures of distinct sessions exported = %d, want all 50", got)
	}
	s.Emit(context.Background(), sessionEvent("ao.sessions.spawn_failed", "retry-7"))
	if got := len(rec.events); got != 50 {
		t.Fatalf("a repeat failure for the same session was exported (%d events)", got)
	}

	// The minute window reopens for session-less failures a minute later.
	later := time.Now().Add(time.Minute + time.Second)
	if !s.reserveSession("ao.sessions.spawn_failed", "", later) {
		t.Fatal("the next minute did not reopen the session-less minute cap")
	}
}

func TestRateLimitedSinkSessionDailyCapStillHolds(t *testing.T) {
	s := NewRateLimitedSink(&recordingSink{}, nil)
	s.UseSessionLifecycle("ao.sessions.spawned", "ao.sessions.spawn_failed")
	start := time.Now()
	forwarded := 0
	for i := 0; i < eventsPerNamePerDaySession+10; i++ {
		if s.reserveSession("ao.sessions.spawned", fmt.Sprintf("hash-%d", i), start.Add(time.Duration(i)*time.Second)) {
			forwarded++
		}
	}
	if forwarded != eventsPerNamePerDaySession {
		t.Fatalf("spawns exported in a day = %d, want the daily cap %d", forwarded, eventsPerNamePerDaySession)
	}
	// An event with no session ID, paced under its minute cap (5 a minute),
	// still stops at the daily cap.
	failed := 0
	for i := 0; i < eventsPerNamePerDaySession+10; i++ {
		if s.reserveSession("ao.sessions.spawn_failed", "", start.Add(time.Duration(i)*12*time.Second)) {
			failed++
		}
	}
	if failed != eventsPerNamePerDaySession {
		t.Fatalf("session-less failures exported = %d, want the daily cap %d", failed, eventsPerNamePerDaySession)
	}
	if !s.reserveSession("ao.sessions.spawned", "hash-next-day", start.Add(25*time.Hour)) {
		t.Fatal("a new day did not reopen the session tier")
	}
}

func TestRateLimitedSinkForgetsOldSessionsAfterTheRetention(t *testing.T) {
	s := NewRateLimitedSink(&recordingSink{}, nil)
	s.UseSessionLifecycle("ao.sessions.ended")
	start := time.Now()
	if !s.reserveSession("ao.sessions.ended", "hash-1", start) {
		t.Fatal("first end dropped")
	}
	if s.reserveSession("ao.sessions.ended", "hash-1", start.Add(6*24*time.Hour)) {
		t.Fatal("a repeat inside the retention was exported")
	}
	// Any later reservation prunes; the old key no longer blocks.
	s.reserveSession("ao.sessions.ended", "hash-2", start.Add(sessionDedupeRetention+time.Hour))
	if _, kept := s.sessionSeen["ao.sessions.ended\x00hash-1"]; kept {
		t.Fatal("an expired session key was kept")
	}
}
