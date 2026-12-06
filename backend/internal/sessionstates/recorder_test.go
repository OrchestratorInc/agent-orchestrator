package sessionstates

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

type memStore struct{ raw []byte }

func (m *memStore) LoadSessionStateRollup(context.Context) ([]byte, error) { return m.raw, nil }
func (m *memStore) SaveSessionStateRollup(_ context.Context, raw []byte) error {
	m.raw = append([]byte(nil), raw...)
	return nil
}

type memSink struct {
	mu     sync.Mutex
	events []ports.TelemetryEvent
}

func (s *memSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, ev)
}
func (s *memSink) Close(context.Context) error { return nil }

func (s *memSink) named(name string) []ports.TelemetryEvent {
	var out []ports.TelemetryEvent
	for _, ev := range s.events {
		if ev.Name == name {
			out = append(out, ev)
		}
	}
	return out
}

type fixture struct {
	store  *memStore
	sink   *memSink
	clock  time.Time
	live   []domain.Session
	optOut bool
	rec    *Recorder
}

func newFixture(store *memStore) *fixture {
	f := &fixture{store: store, sink: &memSink{}, clock: time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)}
	f.rec = New(store, f.sink, func(context.Context) ([]domain.Session, error) { return f.live, nil }, func() bool { return f.optOut }, nil)
	f.rec.now = func() time.Time { return f.clock }
	f.rec.w = newWindow(f.clock)
	return f
}

func sess(id string, kind domain.SessionKind, status domain.SessionStatus) domain.Session {
	return domain.Session{SessionRecord: domain.SessionRecord{ID: domain.SessionID(id), Kind: kind}, Status: status}
}

func (f *fixture) advance(d time.Duration) { f.clock = f.clock.Add(d) }

func TestRollupCountsTransitionsAndTime(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking), sess("o", domain.KindOrchestrator, domain.StatusIdle)}
	f.rec.Sample(ctx) // first sighting: no transition
	f.advance(10 * time.Minute)
	f.live[0].Status = domain.StatusNeedsInput
	f.rec.Sample(ctx)
	f.advance(5 * time.Minute)
	f.rec.Flush(ctx, TriggerQuit, "cmd_q")

	got := f.sink.named(RollupEvent)
	if len(got) != 1 {
		t.Fatalf("rollups = %d, want 1", len(got))
	}
	p := got[0].Payload
	checks := map[string]any{
		"trigger": TriggerQuit, "quit_method": "cmd_q", "transitions_total": int64(1),
		"needs_input_entered": int64(1), "working_entered": int64(0),
		"working_ms": int64(10 * time.Minute / time.Millisecond), "needs_input_ms": int64(5 * time.Minute / time.Millisecond),
		"idle_ms": int64(15 * time.Minute / time.Millisecond), "sessions_seen": 2,
		"worker_transitions": int64(1), "orchestrator_transitions": int64(0), "orchestrator_sessions_seen": 1,
		"window_ms": int64(15 * time.Minute / time.Millisecond),
	}
	for k, want := range checks {
		if p[k] != want {
			t.Errorf("%s = %#v, want %#v", k, p[k], want)
		}
	}
}

func TestRollupSkipsEmptyWindowAndSendsHourly(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.advance(Window)
	f.rec.Sample(ctx)
	if n := len(f.sink.named(RollupEvent)); n != 0 {
		t.Fatalf("empty window sent %d rollups", n)
	}
	f.live[0].Status = domain.StatusIdle
	f.advance(time.Minute)
	f.rec.Sample(ctx)
	f.advance(Window)
	f.rec.Sample(ctx)
	got := f.sink.named(RollupEvent)
	if len(got) != 1 || got[0].Payload["trigger"] != TriggerHourly {
		t.Fatalf("hourly rollup = %+v", got)
	}
}

func TestRollupLeavingLiveListCountsAsTerminated(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.live = nil
	f.rec.Flush(ctx, TriggerShutdown, "")
	p := f.sink.named(RollupEvent)[0].Payload
	if p["terminated_entered"] != int64(1) || p["trigger"] != TriggerShutdown {
		t.Fatalf("payload = %+v", p)
	}
	if _, ok := p["quit_method"]; ok {
		t.Fatal("shutdown must not carry quit_method")
	}
}

func TestRollupRecoveredAfterCrash(t *testing.T) {
	store := &memStore{}
	f := newFixture(store)
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.advance(2 * time.Minute)
	f.live[0].Status = domain.StatusNeedsInput
	f.rec.Sample(ctx) // saved; then the process "dies"

	g := newFixture(store)
	g.clock = f.clock.Add(3 * time.Hour)
	g.rec.Recover(ctx)
	got := g.sink.named(RollupEvent)
	if len(got) != 1 || got[0].Payload["trigger"] != TriggerRecovered {
		t.Fatalf("recovered = %+v", got)
	}
	// Closed at the last moment the old run was seen, not at restart.
	if got[0].Payload["window_ms"] != int64(2*time.Minute/time.Millisecond) {
		t.Fatalf("window_ms = %v", got[0].Payload["window_ms"])
	}
	g.rec.Recover(ctx)
	if len(g.sink.named(RollupEvent)) != 1 {
		t.Fatal("a recovered window must be sent once")
	}
}

func TestRollupDiscardsWindowWhileOptedOut(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.live[0].Status = domain.StatusIdle
	f.rec.Sample(ctx)
	f.optOut = true
	f.rec.Sample(ctx)
	f.optOut = false
	f.rec.Flush(ctx, TriggerShutdown, "")
	if n := len(f.sink.named(RollupEvent)); n != 0 {
		t.Fatalf("window collected while opted out was sent: %d", n)
	}
}

func TestObserveIgnoresArchiveReadsAndUnknownStatus(t *testing.T) {
	f := newFixture(&memStore{})
	f.rec.Observe(domain.SessionRecord{ID: "x"}, domain.StatusTerminated, f.clock)
	f.rec.Observe(domain.SessionRecord{ID: "y"}, "bogus", f.clock)
	f.rec.Observe(domain.SessionRecord{ID: "z", IsTaskPreparation: true}, domain.StatusWorking, f.clock)
	if len(f.rec.w.Sessions) != 0 {
		t.Fatalf("tracked = %+v", f.rec.w.Sessions)
	}
}

func TestQuitSendsSnapshotAndRollup(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{
		sess("a", domain.KindWorker, domain.StatusWorking),
		sess("b", domain.KindWorker, domain.StatusWorking),
		sess("o", domain.KindOrchestrator, domain.StatusIdle),
	}
	f.rec.Sample(ctx)
	f.live[1].Status = domain.StatusNeedsInput
	f.rec.Sample(ctx)
	f.advance(90 * time.Second)
	f.rec.Quit(ctx, "not-a-method", false)

	snaps := f.sink.named(SnapshotEvent)
	if len(snaps) != 1 {
		t.Fatalf("snapshots = %d", len(snaps))
	}
	p := snaps[0].Payload
	want := map[string]any{
		"trigger": TriggerAppQuit, "sessions_working": 1, "sessions_needs_input": 1, "sessions_idle": 1,
		"sessions_merged": 0, "workers_live": 2, "orchestrators_live": 1, "oldest_needs_input_age_ms": int64(90_000),
	}
	for k, v := range want {
		if p[k] != v {
			t.Errorf("%s = %#v, want %#v", k, p[k], v)
		}
	}
	if _, ok := p["sessions_terminated"]; ok {
		t.Error("snapshot counts live sessions only")
	}
	rollups := f.sink.named(RollupEvent)
	if len(rollups) != 1 || rollups[0].Payload["quit_method"] != "other" {
		t.Fatalf("rollup = %+v", rollups)
	}
}

func TestRollupDropsTransitionsSeenWhileOptedOut(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking), sess("b", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.optOut = true
	// A read while opted out, and a session leaving the live list during an
	// opted-out sample, must leave nothing to export.
	f.rec.Observe(domain.SessionRecord{ID: "a", Kind: domain.KindWorker}, domain.StatusIdle, f.clock)
	f.live = f.live[:1]
	f.rec.Sample(ctx)
	f.optOut = false
	f.rec.Flush(ctx, TriggerShutdown, "")
	if n := len(f.sink.named(RollupEvent)); n != 0 {
		t.Fatalf("opted-out transitions were exported: %+v", f.sink.named(RollupEvent))
	}
	// The baseline survives, so the next real change still counts.
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusNeedsInput)}
	f.rec.Flush(ctx, TriggerShutdown, "")
	got := f.sink.named(RollupEvent)
	if len(got) != 1 || got[0].Payload["needs_input_entered"] != int64(1) {
		t.Fatalf("after opt-in = %+v", got)
	}
}

func TestObservedTransitionAdvancesRecoveryClose(t *testing.T) {
	store := &memStore{}
	f := newFixture(store)
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.advance(30 * time.Second)
	f.rec.Observe(domain.SessionRecord{ID: "a", Kind: domain.KindWorker}, domain.StatusIdle, f.clock)
	f.live[0].Status = domain.StatusIdle
	f.rec.Sample(ctx) // the read path keeps it in memory; the sample saves it
	g := newFixture(store)
	g.clock = f.clock.Add(time.Hour)
	g.rec.Recover(ctx)
	got := g.sink.named(RollupEvent)
	if len(got) != 1 || got[0].Payload["window_ms"] != int64(30_000) || got[0].Payload["working_ms"] != int64(30_000) {
		t.Fatalf("recovered = %+v", got)
	}
}

func TestOptedOutSampleKeepsStatusAge(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.live[0].Status = domain.StatusNeedsInput
	f.rec.Sample(ctx) // entered needs_input at 10:00
	f.advance(5 * time.Minute)
	f.optOut = true
	f.rec.Sample(ctx) // opted-out sample at 10:05 resets the accrual baseline only
	f.optOut = false
	f.advance(time.Minute)
	if got := f.rec.Counts(ctx)["oldest_needs_input_age_ms"]; got != int64(6*time.Minute/time.Millisecond) {
		t.Fatalf("oldest_needs_input_age_ms = %v, want 360000", got)
	}
}

func TestOptedOutTimeNeverReachesARollup(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.optOut = true
	f.advance(time.Minute)
	f.rec.Sample(ctx) // opted-out sample at 10:01
	f.optOut = false
	f.advance(20 * time.Second)
	f.rec.Sample(ctx) // the opt-in is noticed here, at 10:01:20
	f.advance(10 * time.Second)
	f.live[0].Status = domain.StatusIdle
	f.rec.Flush(ctx, TriggerShutdown, "")
	got := f.sink.named(RollupEvent)
	if len(got) != 1 || got[0].Payload["working_ms"] != int64(10_000) {
		t.Fatalf("working_ms = %+v, want only the 10 s opted in", got)
	}
}

func TestArchivedMergedReadsDoNotInflateTerminations(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	for range 3 {
		f.rec.Observe(domain.SessionRecord{ID: "old", IsTerminated: true}, domain.StatusMerged, f.clock)
		f.rec.Sample(ctx)
	}
	f.live[0].Status = domain.StatusIdle
	f.rec.Flush(ctx, TriggerShutdown, "")
	p := f.sink.named(RollupEvent)[0].Payload
	if p["terminated_entered"] != int64(0) || p["merged_entered"] != int64(0) || p["sessions_seen"] != 1 {
		t.Fatalf("payload = %+v", p)
	}
}

func TestSteadyStatusTimeReachesTheFirstSentWindow(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.live[0].Status = domain.StatusNeedsInput
	f.rec.Sample(ctx)
	f.rec.Flush(ctx, TriggerShutdown, "") // sends working -> needs_input; needs_input starts here
	start := len(f.sink.named(RollupEvent))
	// Nine quiet hours, then the session moves on.
	for range 9 * 60 {
		f.advance(time.Minute)
		f.rec.Sample(ctx)
	}
	if n := len(f.sink.named(RollupEvent)); n != start {
		t.Fatalf("quiet hours sent %d windows", n-start)
	}
	f.live[0].Status = domain.StatusIdle
	f.rec.Sample(ctx)
	got := f.sink.named(RollupEvent)
	if len(got) != start+1 || got[len(got)-1].Payload["needs_input_ms"] != int64(9*time.Hour/time.Millisecond) {
		t.Fatalf("needs_input_ms = %v, want 9 h", got[len(got)-1].Payload["needs_input_ms"])
	}
}

func TestQuietWindowCarriesAcrossADaemonRestart(t *testing.T) {
	store := &memStore{}
	f := newFixture(store)
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusNeedsInput)}
	f.rec.Sample(ctx)
	f.advance(2 * time.Hour)
	f.rec.Flush(ctx, TriggerShutdown, "") // no transition: nothing sent, window carries
	g := newFixture(store)
	g.clock = f.clock.Add(time.Minute)
	g.rec.Recover(ctx)
	g.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusNeedsInput)}
	g.rec.Sample(ctx)
	g.advance(time.Hour)
	g.live[0].Status = domain.StatusIdle
	g.rec.Sample(ctx)
	got := g.sink.named(RollupEvent)
	if len(got) != 1 || got[0].Payload["needs_input_ms"] != int64(3*time.Hour/time.Millisecond) {
		t.Fatalf("needs_input_ms = %+v, want 3 h (2 before the restart, 1 after)", got)
	}
}

func TestSampleKeepsAStatusAReadRecordedWhileItListed(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	// While the sample lists sessions, a read sees a newer status and a new
	// session spawns; the list the sample then applies is older than both.
	f.rec.source = func(context.Context) ([]domain.Session, error) {
		stale := []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
		f.advance(time.Second)
		f.rec.Observe(domain.SessionRecord{ID: "a", Kind: domain.KindWorker}, domain.StatusNeedsInput, f.clock)
		f.rec.Observe(domain.SessionRecord{ID: "b", Kind: domain.KindWorker}, domain.StatusWorking, f.clock)
		return stale, nil
	}
	f.rec.Sample(ctx)
	f.rec.source = func(context.Context) ([]domain.Session, error) { return f.live, nil }
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusNeedsInput), sess("b", domain.KindWorker, domain.StatusWorking)}
	f.rec.Flush(ctx, TriggerShutdown, "")
	p := f.sink.named(RollupEvent)[0].Payload
	if p["transitions_total"] != int64(1) || p["needs_input_entered"] != int64(1) || p["terminated_entered"] != int64(0) {
		t.Fatalf("payload = %+v, want only the one real change", p)
	}
}

func TestHideAndQuitUseTheirOwnTriggers(t *testing.T) {
	f := newFixture(&memStore{})
	ctx := context.Background()
	f.live = []domain.Session{sess("a", domain.KindWorker, domain.StatusWorking)}
	f.rec.Sample(ctx)
	f.live[0].Status = domain.StatusIdle
	f.rec.Quit(ctx, "window_close", true)
	if s := f.sink.named(SnapshotEvent); len(s) != 1 || s[0].Payload["trigger"] != TriggerAppHidden {
		t.Fatalf("snapshot = %+v", s)
	}
	if r := f.sink.named(RollupEvent); len(r) != 1 || r[0].Payload["trigger"] != TriggerHidden {
		t.Fatalf("rollup = %+v", r)
	}
}
