package memoryguard

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

func liveSession(id string, mode domain.SessionMode, kind domain.SessionKind, activity domain.ActivityState) domain.SessionRecord {
	rec := domain.SessionRecord{ID: domain.SessionID(id), Mode: mode, Kind: kind}
	rec.Activity.State = activity
	if mode == domain.SessionModeChat {
		rec.Metadata.ControllerGeneration = "gen-" + id
	} else {
		rec.Metadata.RuntimeHandleID, rec.Metadata.RuntimeLaunchID = "handle-"+id, "launch-"+id
	}
	return rec
}

func TestCensusAttributesOnlyExclusiveSessionTrees(t *testing.T) {
	base := time.Unix(2_000_000, 0)
	identities, footprints := map[int]procmem.Identity{}, map[int]uint64{}
	for pid, proc := range map[int]struct {
		ppid int
		held uint64
	}{
		100: {1, 1}, 200: {1, 1}, 201: {200, gib}, 202: {201, gib}, 210: {200, 2}, 220: {200, 4}, 230: {200, 4}, 240: {200, 2},
		300: {1, 1}, 301: {300, gib / 2}, 302: {300, 0}, 310: {1, 1}, 320: {1, 1}, 330: {1, 3 * gib}, 400: {1, 1},
	} {
		identities[pid] = procmem.Identity{PPID: proc.ppid, Start: fmt.Sprint("s", pid), StartedAt: base}
		footprints[pid] = proc.held
	}
	identities[230] = procmem.Identity{PPID: 200}
	identities[310] = procmem.Identity{PPID: 1, Start: "s310", StartedAt: base.Add(time.Minute)}
	tui, chat := domain.SessionModeTUI, domain.SessionModeChat
	worker, orch, sub := domain.KindWorker, domain.KindOrchestrator, domain.KindSubagent
	idle, active := domain.ActivityIdle, domain.ActivityActive
	exited := liveSession("tui-exited", tui, worker, domain.ActivityExited)
	noLaunch := liveSession("tui-nolaunch", tui, worker, active)
	noLaunch.Metadata.RuntimeLaunchID = ""
	recs := []domain.SessionRecord{
		liveSession("tui-a", tui, worker, active), liveSession("tui-b", tui, worker, idle),
		liveSession("tui-c", tui, worker, active), liveSession("tui-d", tui, worker, active),
		liveSession("tui-daemon", tui, worker, active), liveSession("tui-unreadable", tui, worker, active),
		liveSession("tui-probe", tui, worker, active), noLaunch, exited,
		liveSession("chat-a", chat, worker, idle), liveSession("chat-reused", chat, worker, active),
		liveSession("chat-pooled", chat, worker, active), liveSession("chat-sub", chat, sub, idle),
		liveSession("chat-orch", chat, orch, idle),
	}
	roots := map[string][]int{
		"handle-tui-a": {201}, "handle-tui-b": {210}, "handle-tui-c": {220}, "handle-tui-d": {220},
		"handle-tui-daemon": {100}, "handle-tui-unreadable": {230}, "handle-tui-nolaunch": {240},
		"handle-tui-exited": {201},
	}
	hosts := map[domain.SessionID]int{"chat-a": 300, "chat-reused": 310, "chat-pooled": 330, "chat-sub": 320, "chat-orch": 400}
	census, err := TakeCensus(context.Background(), CensusDeps{
		ListSessions: func(context.Context) ([]domain.SessionRecord, error) { return recs, nil },
		TerminalRoots: func(_ context.Context, h ports.RuntimeHandle) ([]ports.ProcessRoot, error) {
			if h.ID == "handle-tui-probe" {
				return nil, errors.New("terminal host unavailable")
			}
			var out []ports.ProcessRoot
			for _, pid := range roots[h.ID] {
				out = append(out, ports.ProcessRoot{PID: pid})
			}
			return out, nil
		},
		ChatHost: func(id domain.SessionID) (int, time.Time, bool) {
			return hosts[id], base, id != "chat-pooled"
		},
		Identities: func(context.Context) (map[int]procmem.Identity, error) { return identities, nil },
		Footprint: func(pid int) (uint64, error) {
			if footprints[pid] == 0 {
				return 0, errors.New("operation not permitted")
			}
			return footprints[pid], nil
		},
		Protected: []int{100, 200},
	})
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, c := range census.Candidates {
		got = append(got, string(c.SessionID))
	}
	sort.Strings(got)
	if want := []string{"chat-a", "tui-a", "tui-b"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("candidates = %v, want %v", got, want)
	}
	a, _ := census.Find("tui-a")
	if a.Bytes != 2*gib || len(a.Processes) != 2 || a.Fence.RuntimeLaunchID != "launch-tui-a" || a.Idle {
		t.Fatalf("tui-a = %+v", a)
	}
	if chatA, _ := census.Find("chat-a"); !chatA.Idle || chatA.Fence.ControllerGeneration != "gen-chat-a" || chatA.Bytes != gib/2+1 {
		t.Fatalf("chat-a = %+v", chatA)
	}
	reasons := map[domain.SessionID]string{}
	for _, s := range census.Skips {
		reasons[s.SessionID] = s.Reason
		if s.SessionID == "chat-pooled" && s.Bytes != 3*gib {
			t.Fatalf("shared provider size = %d", s.Bytes)
		}
	}
	want := map[domain.SessionID]string{
		"tui-c": SkipOverlap, "tui-d": SkipOverlap, "tui-daemon": SkipProtected,
		"tui-unreadable": SkipIdentityUnknown, "tui-probe": SkipProbeFailed, "tui-nolaunch": SkipNoFence,
		"chat-reused": SkipPIDReused, "chat-pooled": SkipNoDedicatedHost, "chat-sub": SkipSubagent,
		"chat-orch": SkipOrchestrator,
	}
	if fmt.Sprint(reasons) != fmt.Sprint(want) {
		t.Fatalf("skips = %v\nwant    %v", reasons, want)
	}
}

type world struct {
	mu          sync.Mutex
	level       Level
	queued      []Level
	cands       []Candidate
	censuses    [][]Candidate
	alive       map[int]string
	stops       []domain.SessionID
	fences      []Fence
	hibernated  []domain.SessionID
	stopErr     error
	stopBlocks  bool
	hibernateOK bool
	events      []Event
	censusCalls int
}

func (w *world) pressure(context.Context) (procmem.Pressure, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	level := w.level
	if len(w.queued) > 0 {
		level, w.queued = w.queued[0], w.queued[1:]
	}
	raw := map[Level]float64{LevelNormal: 1, LevelWarn: 2, LevelCritical: 4}[level]
	if raw == 0 {
		return procmem.Pressure{}, errors.New("sysctl failed")
	}
	return procmem.Pressure{Raw: raw, Source: SourceInjected}, nil
}

func (w *world) census(context.Context) (Census, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.censusCalls++
	if len(w.censuses) > 0 {
		next := w.censuses[0]
		w.censuses = w.censuses[1:]
		return Census{Candidates: next}, nil
	}
	return Census{Candidates: append([]Candidate(nil), w.cands...)}, nil
}

func (w *world) identities(context.Context) (map[int]procmem.Identity, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := map[int]procmem.Identity{}
	for pid, start := range w.alive {
		out[pid] = procmem.Identity{Start: start}
	}
	return out, nil
}

func (w *world) kill(id domain.SessionID) {
	var kept []Candidate
	for _, c := range w.cands {
		if c.SessionID == id {
			for _, p := range c.Processes {
				delete(w.alive, p.PID)
			}
			continue
		}
		kept = append(kept, c)
	}
	w.cands = kept
}

func (w *world) StopAgent(ctx context.Context, id domain.SessionID, fence Fence) error {
	w.mu.Lock()
	w.stops, w.fences = append(w.stops, id), append(w.fences, fence)
	blocks, err := w.stopBlocks, w.stopErr
	if !blocks && err == nil {
		w.kill(id)
	}
	w.mu.Unlock()
	if blocks {
		<-ctx.Done()
		return ctx.Err()
	}
	return err
}

func (w *world) Hibernate(_ context.Context, id domain.SessionID) (bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.hibernated = append(w.hibernated, id)
	if w.hibernateOK {
		w.kill(id)
	}
	return w.hibernateOK, nil
}

func candidate(id string, rss uint64, pid int, idle bool) Candidate {
	proc := ProcessIdentity{PID: pid, Start: fmt.Sprint("s", pid)}
	return Candidate{
		SessionID: domain.SessionID(id), Fence: Fence{RuntimeLaunchID: "launch-" + id}, Bytes: rss, Idle: idle,
		Roots: []ProcessIdentity{proc}, Processes: []ProcessIdentity{proc},
	}
}

func newWorld(level Level, cands ...Candidate) *world {
	w := &world{level: level, cands: cands, alive: map[int]string{}}
	for _, c := range cands {
		for _, p := range c.Processes {
			w.alive[p.PID] = p.Start
		}
	}
	return w
}

type clock struct{ now time.Time }

func (c *clock) at(d time.Duration) time.Time { return time.Unix(3_000_000, 0).Add(d) }

func newGuard(w *world, c *clock, mode Mode) *Guard {
	return &Guard{
		Mode: mode, Config: testConfig(), ReadPressure: w.pressure, Census: w.census, Identities: w.identities,
		Actions: w, Notify: func(_ context.Context, e Event) { w.events = append(w.events, e) }, Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now: func() time.Time { return c.now }, settleTimeout: 20 * time.Millisecond, settlePoll: time.Millisecond,
	}
}

func tickAt(t *testing.T, g *Guard, c *clock, at time.Duration, want Outcome) {
	t.Helper()
	c.now = c.at(at)
	if got := g.Tick(context.Background()); got != want {
		t.Fatalf("tick at %s = %s, want %s", at, got, want)
	}
}

func TestGuardStopsOneSessionPerRecoveryWindow(t *testing.T) {
	w := newWorld(LevelCritical, candidate("big", 5*gib, 501, false), candidate("next", 2*gib, 502, false))
	c := &clock{}
	g := newGuard(w, c, ModeEnforce)
	tickAt(t, g, c, 0, OutcomeWatching)
	tickAt(t, g, c, 15*time.Second, OutcomeWatching)
	tickAt(t, g, c, 30*time.Second, OutcomeStopped)
	if fmt.Sprint(w.stops) != "[big]" || w.fences[0] != (Fence{RuntimeLaunchID: "launch-big"}) {
		t.Fatalf("stops = %v fences = %v", w.stops, w.fences)
	}
	if len(w.events) != 1 || w.events[0].Bytes != 5*gib || w.events[0].Level != LevelCritical || w.events[0].Survivors != 0 {
		t.Fatalf("events = %+v", w.events)
	}
	for at := 35 * time.Second; at < 150*time.Second; at += 5 * time.Second {
		tickAt(t, g, c, at, OutcomeRecovering)
	}
	tickAt(t, g, c, 150*time.Second, OutcomeWatching)
	tickAt(t, g, c, 180*time.Second, OutcomeStopped)
	if fmt.Sprint(w.stops) != "[big next]" {
		t.Fatalf("second victim only after recovery and a new sustained episode: %v", w.stops)
	}
}

func TestGuardStaysDormantOnNormalOrUnreadablePressure(t *testing.T) {
	for _, level := range []Level{LevelNormal, LevelUnknown} {
		w := newWorld(level, candidate("big", 9*gib, 501, false))
		c := &clock{}
		g := newGuard(w, c, ModeEnforce)
		for at := time.Duration(0); at < 10*time.Minute; at += 5 * time.Second {
			tickAt(t, g, c, at, OutcomeDormant)
		}
		if w.censusCalls != 0 || len(w.stops) != 0 {
			t.Fatalf("%s: censuses=%d stops=%v", level, w.censusCalls, w.stops)
		}
	}
}

func TestGuardObserveModeNeverStops(t *testing.T) {
	w := newWorld(LevelCritical, candidate("big", 5*gib, 501, false))
	c := &clock{}
	g := newGuard(w, c, ModeObserve)
	tickAt(t, g, c, 0, OutcomeWatching)
	tickAt(t, g, c, 30*time.Second, OutcomeWouldStop)
	tickAt(t, g, c, 35*time.Second, OutcomeRecovering)
	if len(w.stops) != 0 || len(w.hibernated) != 0 || len(w.events) != 0 {
		t.Fatalf("observe mode acted: stops=%v hibernated=%v", w.stops, w.hibernated)
	}
}

func TestGuardRechecksPressureAndIdentityBeforeStopping(t *testing.T) {
	t.Run("pressure eased", func(t *testing.T) {
		w := newWorld(LevelCritical, candidate("big", 5*gib, 501, false))
		c := &clock{}
		g := newGuard(w, c, ModeEnforce)
		tickAt(t, g, c, 0, OutcomeWatching)
		w.queued = []Level{LevelCritical, LevelNormal}
		tickAt(t, g, c, 30*time.Second, OutcomePressureEased)
		if len(w.stops) != 0 {
			t.Fatalf("stopped after pressure eased: %v", w.stops)
		}
	})
	relaunched := candidate("big", 5*gib, 501, false)
	relaunched.Fence.RuntimeLaunchID = "launch-big-2"
	reused := candidate("big", 5*gib, 601, false)
	for name, fresh := range map[string]Candidate{"relaunched": relaunched, "root pid reused": reused} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(LevelCritical, candidate("big", 5*gib, 501, false), candidate("small", 2*gib, 502, false))
			c := &clock{}
			g := newGuard(w, c, ModeEnforce)
			tickAt(t, g, c, 0, OutcomeWatching)
			w.censuses = [][]Candidate{w.cands, {fresh, w.cands[1]}}
			tickAt(t, g, c, 30*time.Second, OutcomeChanged)
			tickAt(t, g, c, 35*time.Second, OutcomeStopped)
			if fmt.Sprint(w.stops) != "[small]" {
				t.Fatalf("a session that changed under the recheck must not be stopped: %v", w.stops)
			}
		})
	}
	t.Run("shrank below the floor", func(t *testing.T) {
		w := newWorld(LevelCritical, candidate("big", 5*gib, 501, false), candidate("small", 2*gib, 502, false))
		c := &clock{}
		g := newGuard(w, c, ModeEnforce)
		tickAt(t, g, c, 0, OutcomeWatching)
		shrunk := candidate("big", gib/2, 501, false)
		w.censuses = [][]Candidate{w.cands, {shrunk, w.cands[1]}}
		tickAt(t, g, c, 30*time.Second, OutcomeShrank)
		if len(w.stops) != 0 {
			t.Fatalf("stopped a session that had shrunk below the floor: %v", w.stops)
		}
		tickAt(t, g, c, 35*time.Second, OutcomeStopped)
		if fmt.Sprint(w.stops) != "[big]" {
			t.Fatalf("a shrink must not exclude the session: %v", w.stops)
		}
	})
	t.Run("fence refused at the stop", func(t *testing.T) {
		w := newWorld(LevelCritical, candidate("big", 5*gib, 501, false))
		w.stopErr = errors.Join(ErrFenceChanged, errors.New("relaunched"))
		c := &clock{}
		g := newGuard(w, c, ModeEnforce)
		tickAt(t, g, c, 0, OutcomeWatching)
		tickAt(t, g, c, 30*time.Second, OutcomeChanged)
		tickAt(t, g, c, 35*time.Second, OutcomeNoCandidate)
		if len(w.events) != 0 {
			t.Fatalf("a refused stop must not be reported: %+v", w.events)
		}
	})
}

func TestGuardStopIsBoundedAndShutdownStopsIt(t *testing.T) {
	w := newWorld(LevelCritical, candidate("big", 5*gib, 501, false), candidate("next", 2*gib, 502, false))
	w.stopBlocks = true
	c := &clock{}
	g := newGuard(w, c, ModeEnforce)
	g.stopTimeout = 30 * time.Millisecond
	tickAt(t, g, c, 0, OutcomeWatching)
	started := time.Now()
	tickAt(t, g, c, 30*time.Second, OutcomeStopFailed)
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("a hung stop held the guard for %s", elapsed)
	}
	ctx, cancel := context.WithCancel(context.Background())
	c.now = c.at(35 * time.Second)
	done := make(chan Outcome, 1)
	go func() { done <- g.Tick(ctx) }()
	cancel()
	select {
	case got := <-done:
		if got != OutcomeStopFailed {
			t.Fatalf("shutdown tick = %s", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown did not end an in-flight stop")
	}
	if fmt.Sprint(w.stops) != "[big next]" || len(w.events) != 0 {
		t.Fatalf("stops = %v events = %v", w.stops, w.events)
	}
	runCtx, stopRun := context.WithCancel(context.Background())
	ran := make(chan struct{})
	go func() { g.Run(runCtx); close(ran) }()
	stopRun()
	select {
	case <-ran:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return on shutdown")
	}
}

func TestGuardCountsAStopWhoseProcessesEndedDespiteAnError(t *testing.T) {
	w := newWorld(LevelCritical, candidate("big", 5*gib, 501, false))
	w.stopErr = errors.New("record exit failed")
	c := &clock{}
	g := newGuard(w, c, ModeEnforce)
	tickAt(t, g, c, 0, OutcomeWatching)
	delete(w.alive, 501)
	tickAt(t, g, c, 30*time.Second, OutcomeStopped)
	tickAt(t, g, c, 35*time.Second, OutcomeRecovering)
}

func TestGuardHibernatesAnIdleChatBeforeStoppingAnActiveSession(t *testing.T) {
	w := newWorld(LevelCritical, candidate("idle", 3*gib, 501, true), candidate("busy", 4*gib, 502, false))
	w.hibernateOK = true
	c := &clock{}
	g := newGuard(w, c, ModeEnforce)
	tickAt(t, g, c, 0, OutcomeWatching)
	tickAt(t, g, c, 30*time.Second, OutcomeHibernated)
	if fmt.Sprint(w.hibernated) != "[idle]" || len(w.stops) != 0 || !w.events[0].Hibernated {
		t.Fatalf("hibernated = %v stops = %v events = %+v", w.hibernated, w.stops, w.events)
	}

	w = newWorld(LevelCritical, candidate("idle", 3*gib, 501, true), candidate("busy", 4*gib, 502, false))
	c = &clock{}
	g = newGuard(w, c, ModeEnforce)
	tickAt(t, g, c, 0, OutcomeWatching)
	tickAt(t, g, c, 30*time.Second, OutcomeHibernateRefused)
	tickAt(t, g, c, 35*time.Second, OutcomeStopped)
	if fmt.Sprint(w.stops) != "[busy]" {
		t.Fatalf("after a refused hibernation the largest session is stopped: %v", w.stops)
	}
}
