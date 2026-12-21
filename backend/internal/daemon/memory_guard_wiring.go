package daemon

import (
	"context"
	"log/slog"
	"os"
	"runtime"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runtime/runtimeselect"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/memoryguard"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

type memoryGuardStore interface {
	ListAllSessions(context.Context) ([]domain.SessionRecord, error)
	memoryguard.ConversationWriter
}

type memoryGuardStopper interface {
	ExitAgentFenced(context.Context, domain.SessionID, sessionmanager.AgentFence) (domain.SessionRecord, error)
	HibernateChatForMemoryPressure(context.Context, domain.SessionID) (bool, error)
}

type memoryGuardActions struct{ sessions memoryGuardStopper }

func (a memoryGuardActions) StopAgent(ctx context.Context, id domain.SessionID, fence memoryguard.Fence) error {
	_, err := a.sessions.ExitAgentFenced(ctx, id, sessionmanager.AgentFence{
		RuntimeLaunchID: fence.RuntimeLaunchID, ControllerGeneration: fence.ControllerGeneration,
	})
	if errors.Is(err, sessionmanager.ErrAgentFenceChanged) {
		return errors.Join(memoryguard.ErrFenceChanged, err)
	}
	return err
}

func (a memoryGuardActions) Hibernate(ctx context.Context, id domain.SessionID) (bool, error) {
	return a.sessions.HibernateChatForMemoryPressure(ctx, id)
}

func newMemoryGuard(cfg config.Config, store memoryGuardStore, rt runtimeselect.Runtime, sessions any, log *slog.Logger) *memoryguard.Guard {
	settings := cfg.MemoryGuard
	if settings.Mode != config.MemoryGuardObserve && settings.Mode != config.MemoryGuardEnforce {
		return nil
	}
	stopper, ok := sessions.(memoryGuardStopper)
	if !ok {
		log.Warn("memory guard: session manager cannot stop agents by launch; guard off")
		return nil
	}
	readPressure := func(context.Context) (procmem.Pressure, error) { return procmem.ReadPressure() }
	if settings.PressureFile != "" {
		readPressure = func(context.Context) (procmem.Pressure, error) {
			return memoryguard.ReadPressureFile(settings.PressureFile)
		}
	} else if runtime.GOOS != "darwin" {
		log.Info("memory guard: no trusted memory-pressure verdict on this platform yet; guard off", "os", runtime.GOOS)
		return nil
	}
	var total uint64
	if sys, err := procmem.ReadSystem(); err == nil {
		total = sys.TotalBytes
	}
	tuning := memoryguard.DefaultConfig(total)
	if settings.MinBytes > 0 {
		tuning.MinBytes, tuning.MinGrowthBytes = settings.MinBytes, settings.MinBytes/2
	}
	if settings.Sustain > 0 {
		tuning.CriticalSustain, tuning.WarnSustain = settings.Sustain, 4*settings.Sustain
	}
	if settings.Recovery > 0 {
		tuning.Recovery = settings.Recovery
	}
	if settings.Interval > 0 {
		tuning.Interval = settings.Interval
	}
	deps := memoryguard.CensusDeps{
		ListSessions: store.ListAllSessions,
		ChatHost: func(id domain.SessionID) (int, time.Time, bool) {
			return persistenthost.SessionHost(cfg.DataDir, string(id))
		},
		Identities: procmem.Identities,
		Footprint:  procmem.Footprint,
		Protected:  []int{os.Getpid(), os.Getppid()},
	}
	if bounded, ok := rt.(ports.RuntimeProcessRootBoundInspector); ok {
		deps.TerminalRoots = bounded.BoundedProcessRoots
	}
	log.Info("memory guard on", "mode", settings.Mode, "injectedPressure", settings.PressureFile != "",
		"minBytes", tuning.MinBytes, "criticalSustain", tuning.CriticalSustain, "warnSustain", tuning.WarnSustain,
		"recovery", tuning.Recovery)
	return &memoryguard.Guard{
		Mode:         memoryguard.Mode(settings.Mode),
		Config:       tuning,
		ReadPressure: readPressure,
		Census:       func(ctx context.Context) (memoryguard.Census, error) { return memoryguard.TakeCensus(ctx, deps) },
		Identities:   procmem.Identities,
		Actions:      memoryGuardActions{sessions: stopper},
		Notify: func(ctx context.Context, e memoryguard.Event) {
			if err := memoryguard.WriteNotice(ctx, store, e, time.Now()); err != nil {
				log.Info("memory guard: could not add the stop notice to the session's conversation", "session", e.SessionID, "err", err)
			}
		},
		Log: log,
	}
}
