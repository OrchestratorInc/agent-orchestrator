// Package memoryguard stops at most one confidently attributed session under sustained memory pressure.
package memoryguard

import (
	"cmp"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

// Level is a memory-pressure verdict the guard can act on.
type Level int

// Pressure levels, ordered from least to most severe.
const (
	LevelUnknown Level = iota
	LevelNormal
	LevelWarn
	LevelCritical
)

func (l Level) String() string {
	switch l {
	case LevelNormal:
		return "normal"
	case LevelWarn:
		return "warn"
	case LevelCritical:
		return "critical"
	default:
		return "unknown"
	}
}

// SourceInjected marks a pressure reading taken from a development file.
const SourceInjected = "injected"

// LevelOf trusts only xnu's kern.memorystatus_vm_pressure_level: 1 normal, 2 warn, 4 critical.
func LevelOf(p procmem.Pressure) Level {
	if p.Source != procmem.PressureSourceMemoryStatus && p.Source != SourceInjected {
		return LevelUnknown
	}
	switch p.Raw {
	case 1:
		return LevelNormal
	case 2:
		return LevelWarn
	case 4:
		return LevelCritical
	default:
		return LevelUnknown
	}
}

// Config tunes how long pressure must last and how large a session must be.
type Config struct {
	Interval        time.Duration
	CriticalSustain time.Duration
	WarnSustain     time.Duration
	Recovery        time.Duration
	MinBytes        uint64
	MinGrowthBytes  uint64
}

// DefaultConfig scales the size floor with the machine.
func DefaultConfig(totalRAM uint64) Config {
	floor := max(uint64(1)<<30, totalRAM/20)
	return Config{
		Interval:        5 * time.Second,
		CriticalSustain: 30 * time.Second,
		WarnSustain:     2 * time.Minute,
		Recovery:        2 * time.Minute,
		MinBytes:        floor,
		MinGrowthBytes:  floor / 2,
	}
}

// Phase is where the policy stands after a reading.
type Phase int

// Policy phases.
const (
	PhaseDormant Phase = iota
	PhaseWatching
	PhaseSustained
	PhaseRecovering
)

// Verdict is one reading; Basis is the level that lasted long enough to act on.
type Verdict struct {
	Phase Phase
	Basis Level
}

// Fence names the agent launch a reading measured.
type Fence struct {
	RuntimeLaunchID      string
	ControllerGeneration string
}

// ProcessIdentity is one process as a single reading saw it.
type ProcessIdentity struct {
	PID   int
	Start string
}

// Candidate is a live session workload attributed to exactly one session.
type Candidate struct {
	SessionID domain.SessionID
	Fence     Fence
	Idle      bool
	// Bytes is physical footprint on macOS, where resident size drops compressed pages.
	Bytes     uint64
	Roots     []ProcessIdentity
	Processes []ProcessIdentity
}

// Choice is the one session the policy picked.
type Choice struct {
	Candidate
	GrowthBytes uint64
	Hibernate   bool
}

type baselineKey struct {
	id    domain.SessionID
	fence Fence
}

// Policy turns pressure readings and session sizes into at most one action per episode, without I/O.
type Policy struct {
	cfg           Config
	since         time.Time
	criticalSince time.Time
	recoverUntil  time.Time
	baseline      map[baselineKey]uint64
	excluded      map[domain.SessionID]bool
	noHibernate   map[domain.SessionID]bool
}

// NewPolicy starts a dormant policy.
func NewPolicy(cfg Config) *Policy {
	p := &Policy{cfg: cfg}
	p.reset()
	return p
}

func (p *Policy) reset() {
	p.since, p.criticalSince = time.Time{}, time.Time{}
	p.baseline = nil
	p.excluded = map[domain.SessionID]bool{}
	p.noHibernate = map[domain.SessionID]bool{}
}

// Observe records one reading; anything but warn or critical ends the episode.
func (p *Policy) Observe(now time.Time, level Level) Verdict {
	if now.Before(p.recoverUntil) {
		return Verdict{Phase: PhaseRecovering}
	}
	if level != LevelWarn && level != LevelCritical {
		p.reset()
		return Verdict{Phase: PhaseDormant}
	}
	if p.since.IsZero() {
		p.since = now
	}
	if level == LevelCritical {
		if p.criticalSince.IsZero() {
			p.criticalSince = now
		}
	} else {
		p.criticalSince = time.Time{}
	}
	switch {
	case !p.criticalSince.IsZero() && now.Sub(p.criticalSince) >= p.cfg.CriticalSustain:
		return Verdict{Phase: PhaseSustained, Basis: LevelCritical}
	case now.Sub(p.since) >= p.cfg.WarnSustain:
		return Verdict{Phase: PhaseSustained, Basis: LevelWarn}
	default:
		return Verdict{Phase: PhaseWatching}
	}
}

// HasBaseline reports whether this episode has measured its sessions yet.
func (p *Policy) HasBaseline() bool { return p.baseline != nil }

// NoteBaseline records the sizes growth is measured from, keeping the first reading.
func (p *Policy) NoteBaseline(cands []Candidate) {
	if p.baseline == nil {
		p.baseline = map[baselineKey]uint64{}
	}
	for _, c := range cands {
		key := baselineKey{c.SessionID, c.Fence}
		if _, ok := p.baseline[key]; !ok {
			p.baseline[key] = c.Bytes
		}
	}
}

func (p *Policy) growth(c Candidate) uint64 {
	base, ok := p.baseline[baselineKey{c.SessionID, c.Fence}]
	if !ok || c.Bytes <= base {
		return 0
	}
	return c.Bytes - base
}

// Select picks the largest qualifying session, preferring an idle Chat holding at least half as much.
func (p *Policy) Select(basis Level, cands []Candidate) (Choice, bool) {
	var active, idle []Choice
	for _, c := range cands {
		if p.excluded[c.SessionID] || c.Bytes < p.cfg.MinBytes {
			continue
		}
		choice := Choice{Candidate: c, GrowthBytes: p.growth(c)}
		if c.Idle && !p.noHibernate[c.SessionID] {
			choice.Hibernate = true
			idle = append(idle, choice)
			continue
		}
		if basis != LevelCritical && choice.GrowthBytes < p.cfg.MinGrowthBytes {
			continue
		}
		active = append(active, choice)
	}
	bestActive, hasActive := largest(active)
	bestIdle, hasIdle := largest(idle)
	if hasIdle && (!hasActive || bestIdle.Bytes*2 >= bestActive.Bytes) {
		return bestIdle, true
	}
	return bestActive, hasActive
}

func largest(choices []Choice) (Choice, bool) {
	if len(choices) == 0 {
		return Choice{}, false
	}
	return slices.MinFunc(choices, func(a, b Choice) int {
		return cmp.Or(
			cmp.Compare(b.Bytes, a.Bytes),
			cmp.Compare(b.GrowthBytes, a.GrowthBytes),
			cmp.Compare(a.SessionID, b.SessionID),
		)
	}), true
}

// Acted ends the episode and starts the recovery window.
func (p *Policy) Acted(now time.Time) {
	p.reset()
	p.recoverUntil = now.Add(p.cfg.Recovery)
}

// Exclude leaves a session out for the rest of the episode.
func (p *Policy) Exclude(id domain.SessionID) { p.excluded[id] = true }

// RefuseHibernation makes an idle session compete as an ordinary one for the rest of the episode.
func (p *Policy) RefuseHibernation(id domain.SessionID) { p.noHibernate[id] = true }
