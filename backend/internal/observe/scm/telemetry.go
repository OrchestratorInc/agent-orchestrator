package scm

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
)

// statsWindow is how often poll and provider request durations are reported:
// one event per window (about 4 a day for an always-on daemon), since a poll
// runs every 30s.
const statsWindow = 6 * time.Hour

// statsSampleMax caps the durations kept per series in one window.
// ponytail: percentiles come from the first statsSampleMax samples of a
// window; a histogram would be exact if a window ever holds more.
const statsSampleMax = 4096

type durationSeries struct {
	ms     []int64
	count  int
	errors int
	// maxMS covers every sample, including those past the percentile cap.
	maxMS int64
}

func (s *durationSeries) add(d time.Duration, failed bool) {
	s.count++
	if failed {
		s.errors++
	}
	ms := max(d.Milliseconds(), 0)
	s.maxMS = max(s.maxMS, ms)
	if len(s.ms) < statsSampleMax {
		s.ms = append(s.ms, ms)
	}
}

// batchFetchError is err, or the first per-observation failure of a batch that
// a composite provider answered without a top-level error, so a failed batch
// counts once as a failed request. A not-found PR is an answer, not a failure.
func batchFetchError(err error, batch []ports.SCMObservation) error {
	if err != nil {
		return err
	}
	for _, obs := range batch {
		if obs.Error != nil && !errors.Is(obs.Error, ports.ErrSCMNotFound) {
			return obs.Error
		}
	}
	return nil
}

// percentile returns the p-th percentile of the kept samples (p 0..100).
func (s *durationSeries) percentile(p int) int64 {
	if len(s.ms) == 0 {
		return 0
	}
	sorted := slices.Clone(s.ms)
	slices.Sort(sorted)
	return sorted[(len(sorted)-1)*p/100]
}

// scmStats aggregates telemetrymeta.SCMPollSummaryEvent for one window. The
// zero value is ready to use.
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
	var payload map[string]any
	if completed.Sub(s.windowStart) >= statsWindow {
		payload = s.drainLocked(completed, o.tick)
	}
	s.mu.Unlock()
	if payload != nil {
		o.telemetry.Emit(context.Background(), statsEvent(telemetrymeta.SCMPollSummaryEvent, completed, payload))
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

// drainLocked builds the window's payload and starts the next window. Each
// request stage gets its own prefixed keys (telemetrymeta.SCMPollSummaryKeys).
func (s *scmStats) drainLocked(now time.Time, tick time.Duration) map[string]any {
	payload := map[string]any{
		"window_ms":  now.Sub(s.windowStart).Milliseconds(),
		"tick_ms":    tick.Milliseconds(),
		"polls":      s.polls.count,
		"slow_polls": s.slowPolls,
		"p50_ms":     s.polls.percentile(50),
		"p95_ms":     s.polls.percentile(95),
		"max_ms":     s.polls.maxMS,
	}
	for stage, series := range s.requests {
		payload[stage+"_requests"] = series.count
		payload[stage+"_errors"] = series.errors
		payload[stage+"_p95_ms"] = series.percentile(95)
		payload[stage+"_max_ms"] = series.maxMS
	}
	s.windowStart, s.polls, s.slowPolls, s.requests = now, durationSeries{}, 0, nil
	return payload
}

func statsEvent(name string, at time.Time, payload map[string]any) ports.TelemetryEvent {
	return ports.TelemetryEvent{Name: name, Source: "scm_observer", OccurredAt: at, Level: ports.TelemetryLevelInfo, Payload: payload}
}

// reportRateLimited emits ao.scm_providers.rate_limited when a provider enters a new
// cooldown (not when an active one is extended). Rare by nature.
func (o *Observer) reportRateLimited(provider string, cooldown time.Duration) {
	if o.telemetry == nil {
		return
	}
	o.telemetry.Emit(context.Background(), statsEvent("ao.scm_providers.rate_limited", time.Now(), map[string]any{
		"provider":    provider,
		"cooldown_ms": cooldown.Milliseconds(),
	}))
}
