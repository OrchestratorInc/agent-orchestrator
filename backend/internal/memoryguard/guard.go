package memoryguard

import (
	"context"
	"log/slog"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

// Mode selects whether the guard acts or only logs what it would do.
type Mode string

// Guard modes.
const (
	ModeObserve Mode = "observe"
	ModeEnforce Mode = "enforce"
)

// ErrFenceChanged reports that the session no longer runs the measured launch, so nothing was stopped.
var ErrFenceChanged = errors.New("memoryguard: session launch changed since it was measured")

// Actions are the per-session stops the guard may use.
type Actions interface {
	StopAgent(ctx context.Context, id domain.SessionID, fence Fence) error
	Hibernate(ctx context.Context, id domain.SessionID) (bool, error)
}

// Event is one action the guard took; Survivors are captured processes that outlived it.
type Event struct {
	SessionID   domain.SessionID
	Fence       Fence
	Hibernated  bool
	Level       Level
	Bytes       uint64
	GrowthBytes uint64
	Survivors   int
}

// Outcome is what one tick did.
type Outcome string

// Tick outcomes.
const (
	OutcomeDormant          Outcome = "dormant"
	OutcomeWatching         Outcome = "watching"
	OutcomeRecovering       Outcome = "recovering"
	OutcomeCensusFailed     Outcome = "census_failed"
	OutcomeNoCandidate      Outcome = "no_candidate"
	OutcomePressureEased    Outcome = "pressure_eased"
	OutcomeChanged          Outcome = "changed"
	OutcomeShrank           Outcome = "shrank"
	OutcomeWouldStop        Outcome = "would_stop"
	OutcomeHibernateRefused Outcome = "hibernate_refused"
	OutcomeStopFailed       Outcome = "stop_failed"
	OutcomeHibernated       Outcome = "hibernated"
	OutcomeStopped          Outcome = "stopped"
)

const (
	censusTimeout = 15 * time.Second
	stopTimeout   = 45 * time.Second
	settleTimeout = 5 * time.Second
	settlePoll    = 250 * time.Millisecond
)

// Guard applies the policy to live readings, one tick at a time.
type Guard struct {
	Mode         Mode
	Config       Config
	ReadPressure func(context.Context) (procmem.Pressure, error)
	Census       func(context.Context) (Census, error)
	Identities   func(context.Context) (map[int]procmem.Identity, error)
	Actions      Actions
	Notify       func(context.Context, Event)
	Log          *slog.Logger
	Now          func() time.Time

	policy        *Policy
	lastLevel     Level
	coverageShown bool
	quietShown    bool
	stopTimeout   time.Duration
	settleTimeout time.Duration
	settlePoll    time.Duration
}

// Run ticks every Interval until ctx ends; every read and stop is bounded and derived from ctx.
func (g *Guard) Run(ctx context.Context) {
	ticker := time.NewTicker(g.Config.Interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			g.Tick(ctx)
		}
	}
}

// Tick takes one pressure reading and acts on it.
func (g *Guard) Tick(ctx context.Context) Outcome {
	if g.policy == nil {
		g.policy = NewPolicy(g.Config)
	}
	verdict := g.policy.Observe(g.now(), g.level(ctx))
	switch verdict.Phase {
	case PhaseDormant:
		g.endEpisode()
		return OutcomeDormant
	case PhaseRecovering:
		return OutcomeRecovering
	case PhaseWatching:
		if !g.policy.HasBaseline() {
			census, err := g.census(ctx)
			if err != nil {
				g.log().Warn("memory guard: could not measure sessions", "err", err)
				return OutcomeCensusFailed
			}
			g.policy.NoteBaseline(census.Candidates)
		}
		return OutcomeWatching
	default:
		return g.decide(ctx, verdict.Basis)
	}
}

func (g *Guard) decide(ctx context.Context, basis Level) Outcome {
	census, err := g.census(ctx)
	if err != nil {
		g.log().Warn("memory guard: could not measure sessions", "err", err)
		return OutcomeCensusFailed
	}
	if !g.policy.HasBaseline() {
		g.policy.NoteBaseline(census.Candidates)
	}
	g.showCoverage(census, basis)
	choice, ok := g.policy.Select(basis, census.Candidates)
	if !ok {
		if !g.quietShown {
			g.quietShown = true
			g.log().Info("memory guard: no session is large enough to stop", "pressure", basis.String(),
				"candidates", len(census.Candidates), "largestBytes", mostBytes(census.Candidates), "minBytes", g.Config.MinBytes)
		}
		return OutcomeNoCandidate
	}
	if level := g.level(ctx); level < basis {
		return OutcomePressureEased
	}
	fresh, err := g.census(ctx)
	if err != nil {
		g.log().Warn("memory guard: could not recheck session", "session", choice.SessionID, "err", err)
		return OutcomeCensusFailed
	}
	current, ok := fresh.Find(choice.SessionID)
	if !ok || current.Fence != choice.Fence || !slices.Equal(current.Roots, choice.Roots) {
		g.policy.Exclude(choice.SessionID)
		g.log().Info("memory guard: session changed before it could be stopped", "session", choice.SessionID)
		return OutcomeChanged
	}
	if current.Bytes < g.Config.MinBytes {
		g.log().Info("memory guard: session shrank before it could be stopped", "session", choice.SessionID,
			"memoryBytes", current.Bytes)
		return OutcomeShrank
	}
	choice.Bytes, choice.Processes = current.Bytes, current.Processes
	if g.Mode != ModeEnforce {
		g.log().Warn("memory guard: would stop session", "session", choice.SessionID, "pressure", basis.String(),
			"memoryBytes", choice.Bytes, "growthBytes", choice.GrowthBytes, "hibernate", choice.Hibernate)
		g.policy.Acted(g.now())
		g.endEpisode()
		return OutcomeWouldStop
	}
	return g.execute(ctx, basis, choice)
}

func (g *Guard) execute(ctx context.Context, basis Level, choice Choice) Outcome {
	timeout := g.stopTimeout
	if timeout == 0 {
		timeout = stopTimeout
	}
	stopCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if choice.Hibernate {
		hibernated, err := g.Actions.Hibernate(stopCtx, choice.SessionID)
		if err != nil || !hibernated {
			g.policy.RefuseHibernation(choice.SessionID)
			g.log().Info("memory guard: idle session could not be hibernated", "session", choice.SessionID, "err", err)
			return OutcomeHibernateRefused
		}
	} else if err := g.Actions.StopAgent(stopCtx, choice.SessionID, choice.Fence); err != nil {
		if errors.Is(err, ErrFenceChanged) {
			g.policy.Exclude(choice.SessionID)
			return OutcomeChanged
		}
		if survivors := g.settle(ctx, choice.Processes); survivors == len(choice.Processes) {
			g.policy.Exclude(choice.SessionID)
			g.log().Warn("memory guard: stopping session failed", "session", choice.SessionID, "err", err)
			return OutcomeStopFailed
		}
		g.log().Warn("memory guard: session stop reported an error after its processes ended", "session", choice.SessionID, "err", err)
	}
	event := Event{
		SessionID: choice.SessionID, Fence: choice.Fence, Hibernated: choice.Hibernate, Level: basis,
		Bytes: choice.Bytes, GrowthBytes: choice.GrowthBytes, Survivors: g.settle(ctx, choice.Processes),
	}
	g.policy.Acted(g.now())
	g.endEpisode()
	g.log().Warn("memory guard: stopped session to relieve memory pressure", "session", event.SessionID,
		"pressure", basis.String(), "memoryBytes", event.Bytes, "growthBytes", event.GrowthBytes,
		"hibernated", event.Hibernated, "survivingProcesses", event.Survivors)
	if g.Notify != nil {
		g.Notify(context.WithoutCancel(ctx), event)
	}
	if choice.Hibernate {
		return OutcomeHibernated
	}
	return OutcomeStopped
}

func (g *Guard) settle(ctx context.Context, procs []ProcessIdentity) int {
	timeout, poll := g.settleTimeout, g.settlePoll
	if timeout == 0 {
		timeout, poll = settleTimeout, settlePoll
	}
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(poll)
	defer ticker.Stop()
	for {
		survivors := len(procs)
		if identities, err := g.Identities(ctx); err == nil {
			survivors = Survivors(identities, procs)
		}
		if survivors == 0 {
			return 0
		}
		select {
		case <-ctx.Done():
			return survivors
		case <-deadline.C:
			return survivors
		case <-ticker.C:
		}
	}
}

func (g *Guard) level(ctx context.Context) Level {
	pressure, err := g.ReadPressure(ctx)
	level := LevelUnknown
	if err == nil {
		level = LevelOf(pressure)
	}
	if level != g.lastLevel {
		g.log().Info("memory guard: pressure level changed", "from", g.lastLevel.String(), "to", level.String(),
			"source", pressure.Source, "raw", pressure.Raw, "err", err)
		g.lastLevel = level
	}
	return level
}

func (g *Guard) census(ctx context.Context) (Census, error) {
	censusCtx, cancel := context.WithTimeout(ctx, censusTimeout)
	defer cancel()
	started := time.Now()
	census, err := g.Census(censusCtx)
	g.log().Debug("memory guard: census", "took", time.Since(started), "candidates", len(census.Candidates),
		"skipped", len(census.Skips), "err", err)
	return census, err
}

func (g *Guard) endEpisode() {
	g.coverageShown, g.quietShown = false, false
}

func mostBytes(candidates []Candidate) uint64 {
	var most uint64
	for _, c := range candidates {
		most = max(most, c.Bytes)
	}
	return most
}

func (g *Guard) showCoverage(census Census, basis Level) {
	if g.coverageShown {
		return
	}
	g.coverageShown = true
	for _, skip := range census.Skips {
		if skip.Bytes >= g.Config.MinBytes {
			g.log().Warn("memory guard: large session left out", "session", skip.SessionID, "reason", skip.Reason,
				"memoryBytes", skip.Bytes, "pressure", basis.String())
			continue
		}
		g.log().Info("memory guard: session left out", "session", skip.SessionID, "reason", skip.Reason, "memoryBytes", skip.Bytes)
	}
}

func (g *Guard) now() time.Time {
	if g.Now != nil {
		return g.Now()
	}
	return time.Now()
}

func (g *Guard) log() *slog.Logger {
	if g.Log != nil {
		return g.Log
	}
	return slog.Default()
}
