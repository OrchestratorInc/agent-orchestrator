package memoryguard

import (
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

const gib = uint64(1) << 30

func testConfig() Config {
	return Config{
		Interval: 5 * time.Second, CriticalSustain: 30 * time.Second, WarnSustain: 2 * time.Minute,
		Recovery: 2 * time.Minute, MinBytes: gib, MinGrowthBytes: gib / 2,
	}
}

func TestLevelOfTrustsOnlyTheKernelVerdict(t *testing.T) {
	cases := []struct {
		pressure procmem.Pressure
		want     Level
	}{
		{procmem.Pressure{Raw: 1, Source: procmem.PressureSourceMemoryStatus}, LevelNormal},
		{procmem.Pressure{Raw: 2, Source: procmem.PressureSourceMemoryStatus}, LevelWarn},
		{procmem.Pressure{Raw: 4, Source: procmem.PressureSourceMemoryStatus}, LevelCritical},
		{procmem.Pressure{Raw: 0, Source: procmem.PressureSourceMemoryStatus}, LevelUnknown},
		{procmem.Pressure{Raw: 3, Source: procmem.PressureSourceMemoryStatus}, LevelUnknown},
		{procmem.Pressure{Raw: 99, Source: procmem.PressureSourceAvailablePct}, LevelUnknown},
		{procmem.Pressure{Raw: 80, Source: procmem.PressureSourcePSI}, LevelUnknown},
		{procmem.Pressure{Raw: 4, Source: SourceInjected}, LevelCritical},
	}
	for _, tc := range cases {
		if got := LevelOf(tc.pressure); got != tc.want {
			t.Errorf("LevelOf(%+v) = %s, want %s", tc.pressure, got, tc.want)
		}
	}
}

func TestObserveActsOnlyOnSustainedPressure(t *testing.T) {
	type step struct {
		at    time.Duration
		level Level
		want  Verdict
	}
	watching := Verdict{Phase: PhaseWatching}
	dormant := Verdict{Phase: PhaseDormant}
	cases := map[string][]step{
		"critical held for the sustain window": {
			{0, LevelCritical, watching}, {20 * time.Second, LevelCritical, watching},
			{30 * time.Second, LevelCritical, Verdict{Phase: PhaseSustained, Basis: LevelCritical}},
		},
		"a normal reading is transient and restarts the clock": {
			{0, LevelCritical, watching}, {20 * time.Second, LevelNormal, dormant},
			{25 * time.Second, LevelCritical, watching}, {50 * time.Second, LevelCritical, watching},
			{55 * time.Second, LevelCritical, Verdict{Phase: PhaseSustained, Basis: LevelCritical}},
		},
		"a sensor error never counts toward an action": {
			{0, LevelCritical, watching}, {25 * time.Second, LevelUnknown, dormant},
			{30 * time.Second, LevelCritical, watching},
		},
		"warning needs the longer window": {
			{0, LevelWarn, watching}, {90 * time.Second, LevelWarn, watching},
			{2 * time.Minute, LevelWarn, Verdict{Phase: PhaseSustained, Basis: LevelWarn}},
		},
		"critical dipping to warning restarts only the critical clock": {
			{0, LevelCritical, watching}, {25 * time.Second, LevelWarn, watching},
			{40 * time.Second, LevelCritical, watching}, {65 * time.Second, LevelCritical, watching},
			{70 * time.Second, LevelCritical, Verdict{Phase: PhaseSustained, Basis: LevelCritical}},
		},
	}
	for name, steps := range cases {
		t.Run(name, func(t *testing.T) {
			p := NewPolicy(testConfig())
			start := time.Unix(1_000_000, 0)
			for _, s := range steps {
				if got := p.Observe(start.Add(s.at), s.level); got != s.want {
					t.Fatalf("at %s with %s: got %+v, want %+v", s.at, s.level, got, s.want)
				}
			}
		})
	}
}

func TestRecoveryWindowThenFreshEpisode(t *testing.T) {
	p := NewPolicy(testConfig())
	start := time.Unix(1_000_000, 0)
	p.Observe(start, LevelCritical)
	if v := p.Observe(start.Add(30*time.Second), LevelCritical); v.Phase != PhaseSustained {
		t.Fatalf("not sustained: %+v", v)
	}
	p.NoteBaseline([]Candidate{{SessionID: "a", Bytes: gib}})
	p.Exclude("b")
	acted := start.Add(31 * time.Second)
	p.Acted(acted)
	if v := p.Observe(acted.Add(119*time.Second), LevelCritical); v.Phase != PhaseRecovering {
		t.Fatalf("inside the recovery window: %+v", v)
	}
	if p.HasBaseline() || p.excluded["b"] {
		t.Fatal("acting must clear the episode's baseline and exclusions")
	}
	after := acted.Add(2 * time.Minute)
	if v := p.Observe(after, LevelCritical); v.Phase != PhaseWatching {
		t.Fatalf("a new episode must start from scratch: %+v", v)
	}
	if v := p.Observe(after.Add(30*time.Second), LevelCritical); v.Phase != PhaseSustained {
		t.Fatalf("a second victim needs another full sustain window: %+v", v)
	}
}

func TestSelectChoosesOneSubstantialSession(t *testing.T) {
	fence := Fence{RuntimeLaunchID: "launch-1"}
	cand := func(id string, rss uint64, idle bool) Candidate {
		return Candidate{SessionID: domain.SessionID(id), Fence: fence, Bytes: rss, Idle: idle}
	}
	cases := []struct {
		name      string
		basis     Level
		baseline  []Candidate
		cands     []Candidate
		refuse    domain.SessionID
		exclude   domain.SessionID
		want      domain.SessionID
		hibernate bool
	}{
		{name: "largest above the floor", basis: LevelCritical,
			cands: []Candidate{cand("a", 2*gib, false), cand("b", 5*gib, false), cand("c", gib/2, false)}, want: "b"},
		{name: "nothing reaches the floor", basis: LevelCritical,
			cands: []Candidate{cand("a", gib-1, false)}},
		{name: "warning stops only a session that grew", basis: LevelWarn,
			baseline: []Candidate{cand("a", 3*gib, false), cand("b", 2*gib, false)},
			cands:    []Candidate{cand("a", 3*gib+gib/10, false), cand("b", 4*gib, false)}, want: "b"},
		{name: "warning with no growth stops nothing", basis: LevelWarn,
			baseline: []Candidate{cand("a", 6*gib, false)}, cands: []Candidate{cand("a", 6*gib, false)}},
		{name: "a session first seen mid-episode has no known growth", basis: LevelWarn,
			baseline: []Candidate{}, cands: []Candidate{cand("new", 6*gib, false)}},
		{name: "an idle chat of comparable size is hibernated first", basis: LevelCritical,
			cands: []Candidate{cand("busy", 3*gib, false), cand("idle", 2*gib, true)}, want: "idle", hibernate: true},
		{name: "a small idle chat does not shield a runaway", basis: LevelCritical,
			cands: []Candidate{cand("busy", 6*gib, false), cand("idle", gib+gib/5, true)}, want: "busy"},
		{name: "an idle chat that refused hibernation competes as a stop", basis: LevelCritical,
			cands: []Candidate{cand("idle", 4*gib, true), cand("busy", 3*gib, false)}, refuse: "idle", want: "idle"},
		{name: "an excluded session is not retried", basis: LevelCritical,
			cands: []Candidate{cand("a", 5*gib, false), cand("b", 2*gib, false)}, exclude: "a", want: "b"},
		{name: "ties break by session id", basis: LevelCritical,
			cands: []Candidate{cand("z", 2*gib, false), cand("m", 2*gib, false)}, want: "m"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := NewPolicy(testConfig())
			if tc.baseline != nil {
				p.NoteBaseline(tc.baseline)
			}
			if tc.refuse != "" {
				p.RefuseHibernation(tc.refuse)
			}
			if tc.exclude != "" {
				p.Exclude(tc.exclude)
			}
			got, ok := p.Select(tc.basis, tc.cands)
			if tc.want == "" {
				if ok {
					t.Fatalf("chose %s, want none", got.SessionID)
				}
				return
			}
			if !ok || got.SessionID != tc.want || got.Hibernate != tc.hibernate {
				t.Fatalf("chose %q (ok=%v hibernate=%v), want %q hibernate=%v", got.SessionID, ok, got.Hibernate, tc.want, tc.hibernate)
			}
		})
	}
}
