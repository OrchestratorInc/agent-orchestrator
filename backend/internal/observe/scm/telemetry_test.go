package scm

import (
	"context"
	"errors"
	"os"
	"regexp"
	"slices"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
)

type statsSink struct{ events []ports.TelemetryEvent }

func (s *statsSink) Emit(_ context.Context, ev ports.TelemetryEvent) { s.events = append(s.events, ev) }
func (*statsSink) Close(context.Context) error                       { return nil }

// Every provider request stage must be in the exported vocabulary, or its
// summary keys are dropped by the export allowlist.
func TestProviderRequestStagesAreInTheTelemetryVocabulary(t *testing.T) {
	src, err := os.ReadFile("observer.go")
	if err != nil {
		t.Fatal(err)
	}
	matches := regexp.MustCompile(`logProviderRequest\("([a-z_]+)"`).FindAllStringSubmatch(string(src), -1)
	if len(matches) == 0 {
		t.Fatal("found no logProviderRequest stages")
	}
	for _, m := range matches {
		if !slices.Contains(telemetrymeta.SCMRequestStages, m[1]) {
			t.Errorf("stage %q is missing from telemetrymeta.SCMRequestStages", m[1])
		}
	}
}

func TestPollSummaryIsEmittedOncePerWindow(t *testing.T) {
	sink := &statsSink{}
	o := New(nil, nil, nil, Config{Tick: 30 * time.Second, Telemetry: sink})
	start := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	o.recordProviderRequest("fetch_pull_requests", 200*time.Millisecond, false)
	o.recordProviderRequest("fetch_pull_requests", 900*time.Millisecond, true)
	o.recordPoll(start, start.Add(2*time.Second))
	o.recordPoll(start.Add(time.Minute), start.Add(time.Minute+45*time.Second)) // slower than the tick
	if len(sink.events) != 0 {
		t.Fatalf("summary emitted before the window ended: %#v", sink.events)
	}
	end := start.Add(statsWindow)
	o.recordPoll(end.Add(-time.Second), end)
	if len(sink.events) != 1 || sink.events[0].Name != telemetrymeta.SCMPollSummaryEvent {
		t.Fatalf("events = %#v, want one %s", sink.events, telemetrymeta.SCMPollSummaryEvent)
	}
	p := sink.events[0].Payload
	want := map[string]any{
		"polls": 3, "slow_polls": 1, "max_ms": int64(45000), "tick_ms": int64(30000),
		"fetch_pull_requests_requests": 2, "fetch_pull_requests_errors": 1, "fetch_pull_requests_max_ms": int64(900),
	}
	for k, v := range want {
		if p[k] != v {
			t.Fatalf("%s = %#v, want %#v (payload %#v)", k, p[k], v, p)
		}
	}
	allowed := telemetrymeta.SCMPollSummaryKeys()
	for k := range p {
		if !slices.Contains(allowed, k) {
			t.Errorf("payload key %q is not in SCMPollSummaryKeys", k)
		}
	}
	// The next window starts empty.
	o.recordPoll(end, end.Add(time.Second))
	if len(sink.events) != 1 {
		t.Fatalf("a new window emitted early: %d events", len(sink.events))
	}
}

func TestRateLimitIsReportedOncePerCooldown(t *testing.T) {
	sink := &statsSink{}
	o := New(nil, nil, nil, Config{Telemetry: sink})
	now := time.Now()
	o.setRateLimitCooldown(now, "github", time.Minute)
	o.setRateLimitCooldown(now.Add(10*time.Second), "github", 2*time.Minute) // extends the active one
	o.setRateLimitCooldown(now.Add(5*time.Minute), "github", time.Minute)    // a new cooldown
	var got []ports.TelemetryEvent
	for _, ev := range sink.events {
		if ev.Name == "ao.scm_providers.rate_limited" {
			got = append(got, ev)
		}
	}
	if len(got) != 2 || got[0].Payload["provider"] != "github" || got[0].Payload["cooldown_ms"] != int64(60000) {
		t.Fatalf("rate_limited events = %#v, want 2 starting with github 60000", got)
	}
}

func TestSeriesMaxCoversSamplesPastTheCap(t *testing.T) {
	var s durationSeries
	for range statsSampleMax {
		s.add(100*time.Millisecond, false)
	}
	s.add(time.Second, false)
	if s.maxMS != 1000 || s.count != statsSampleMax+1 {
		t.Fatalf("max = %d count = %d, want 1000 and %d", s.maxMS, s.count, statsSampleMax+1)
	}
}

func TestBatchFetchErrorCountsPerObservationFailures(t *testing.T) {
	failed := []ports.SCMObservation{{Fetched: true}, {Error: ports.ErrSCMNotFound}, {Error: context.DeadlineExceeded}}
	if err := batchFetchError(nil, failed); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the per-observation failure", err)
	}
	if err := batchFetchError(nil, failed[:2]); err != nil {
		t.Fatalf("a not-found PR counted as a failed request: %v", err)
	}
}
