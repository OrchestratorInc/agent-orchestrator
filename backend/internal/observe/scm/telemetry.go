package scm

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// statsWindow is how often poll and provider request durations are reported.
// A poll runs every 30s, so they are aggregated rather than sent per poll.
const statsWindow = time.Hour

// statsSampleMax caps the durations kept per series in one window.
// ponytail: percentiles come from the first statsSampleMax samples of a
// window; a histogram would be exact if a window ever holds more.
const statsSampleMax = 4096

type durationSeries struct {
	ms     []int64
	count  int
	errors int
}

func (s *durationSeries) add(d time.Duration, failed bool) {
	s.count++
	if failed {
		s.errors++
	}
	if len(s.ms) < statsSampleMax {
		s.ms = append(s.ms, max(d.Milliseconds(), 0))
	}
}

// summary adds count and p50/p95/max of the series to payload.
func (s *durationSeries) summary(payload map[string]any) {
	sorted := slices.Clone(s.ms)
	slices.Sort(sorted)
	at := func(p int) int64 { return sorted[(len(sorted)-1)*p/100] }
	payload["p50_ms"], payload["p95_ms"], payload["max_ms"] = at(50), at(95), sorted[len(sorted)-1]
}

// scmStats aggregates ao.scm.poll_stats and ao.scm.provider_request_stats for
// one window. The zero value is ready to use.
type scmStats struct {
	mu          sync.Mutex
	windowStart time.Time
	polls       durationSeries
	slowPolls   int
	requests    map[string]*durationSeries // stage, a fixed internal vocabulary
}

// recordPoll adds one poll and reports the window when it is over.
func (o *Observer) recordPoll(started, completed time.Time) {
	if o.telemetry == nil {
		return
	}
	s := &o.stats
	s.mu.Lock()
	if s.windowStart.IsZero() {
		s.windowStart = started
	}
	d := completed.Sub(started)
	s.polls.add(d, false)
	if d >= o.tick {
		s.slowPolls++
	}
	var events []ports.TelemetryEvent
	if completed.Sub(s.windowStart) >= statsWindow {
		events = s.drainLocked(completed, o.tick)
	}
	s.mu.Unlock()
	for _, ev := range events {
		o.telemetry.Emit(context.Background(), ev)
	}
}

// recordProviderRequest adds one provider call under its stage.
func (o *Observer) recordProviderRequest(stage string, d time.Duration, failed bool) {
	if o.telemetry == nil {
		return
	}
	s := &o.stats
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.requests == nil {
		s.requests = map[string]*durationSeries{}
	}
	series := s.requests[stage]
	if series == nil {
		series = &durationSeries{}
		s.requests[stage] = series
	}
	series.add(d, failed)
}

// drainLocked builds the window's events and starts the next window.
func (s *scmStats) drainLocked(now time.Time, tick time.Duration) []ports.TelemetryEvent {
	window := now.Sub(s.windowStart).Milliseconds()
	var events []ports.TelemetryEvent
	if s.polls.count > 0 {
		payload := map[string]any{"window_ms": window, "tick_ms": tick.Milliseconds(), "polls": s.polls.count, "slow_polls": s.slowPolls}
		s.polls.summary(payload)
		events = append(events, statsEvent("ao.scm.poll_stats", now, payload))
	}
	for stage, series := range s.requests {
		payload := map[string]any{"window_ms": window, "stage": stage, "requests": series.count, "errors": series.errors}
		series.summary(payload)
		events = append(events, statsEvent("ao.scm.provider_request_stats", now, payload))
	}
	s.windowStart, s.polls, s.slowPolls, s.requests = now, durationSeries{}, 0, nil
	return events
}

func statsEvent(name string, at time.Time, payload map[string]any) ports.TelemetryEvent {
	return ports.TelemetryEvent{Name: name, Source: "scm_observer", OccurredAt: at, Level: ports.TelemetryLevelInfo, Payload: payload}
}

// reportRateLimited emits ao.scm.rate_limited when a provider enters a new
// cooldown (not when an active one is extended). Rare by nature.
func (o *Observer) reportRateLimited(provider string, cooldown time.Duration) {
	if o.telemetry == nil {
		return
	}
	o.telemetry.Emit(context.Background(), statsEvent("ao.scm.rate_limited", time.Now(), map[string]any{
		"provider":    provider,
		"cooldown_ms": cooldown.Milliseconds(),
	}))
}
