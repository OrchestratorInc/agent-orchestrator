package daemon

import (
	"context"
	"log/slog"
	"path/filepath"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/systeminstall"
	sessionmanager "github.com/OrchestratorInc/agent-orchestrator/backend/internal/session_manager"
)

// versionRefreshSweepTick paces moves to a newly installed harness release.
// Sessions must already have been quiet for VersionRefreshIdle, so a tick
// only bounds how long after that they wait.
const versionRefreshSweepTick = time.Minute

type versionRefreshSettings interface {
	VersionRefreshEnabled(ctx context.Context) bool
}

// runVersionRefreshSweep moves idle Chat sessions, and with
// AO_TUI_VERSION_REFRESH idle terminal sessions, still on a replaced harness
// release to the installed one, and removes Homebrew kegs kept for sessions
// that have all moved. It runs whether or not idle hibernation is on, and a
// moved chat is always started again right away on the new release. Each pass
// also resumes the sessions the last desktop quit stopped mid-turn, so they
// carry on after a restart without a person asking them to.
func runVersionRefreshSweep(ctx context.Context, cfg config.Config, settings versionRefreshSettings, sessions sessionLifecycle, installs *systeminstall.Service, startupReconciled <-chan struct{}, log *slog.Logger) {
	timer := time.NewTimer(versionRefreshSweepTick + 17*time.Second)
	defer timer.Stop()
	gauge := staleSessionsGauge{log: log}
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			timer.Reset(versionRefreshSweepTick)
		}
		gauge.observe(ctx, sessions)
		policy := versionRefreshPolicy(ctx, cfg, settings)
		if policy.Chats {
			if err := sessions.RefreshStaleChats(ctx, policy.MinIdle); err != nil && ctx.Err() == nil {
				log.Warn("moving idle chats to the installed harness release failed", "err", err)
			}
		}
		if policy.Terminals {
			if err := sessions.RefreshStaleTerminals(ctx, policy.MinIdle); err != nil && ctx.Err() == nil {
				log.Warn("restarting idle terminals on the installed harness release failed", "err", err)
			}
		}
		if err := sessions.RetryVersionMoves(ctx); err != nil && ctx.Err() == nil {
			log.Warn("resuming sessions after a failed version move failed", "err", err)
		}
		// Resuming waits for the startup reconcile: it reattaches the agents
		// that survived, and a resume racing it could start a second one.
		if reconciled(startupReconciled) {
			if err := sessions.ResumeAfterQuit(ctx); err != nil && ctx.Err() == nil {
				log.Warn("resuming interrupted sessions and starting orchestrators failed", "err", err)
			}
		}
		if installs != nil {
			installs.RunDeferredCleanups(ctx)
			installs.RemoveUnusedManagedReleases(ctx)
		}
	}
}

// staleSessionsGauge reports stale-session counts every staleSessionsEvery,
// and only for harnesses that have some now or had some at the last report.
type staleSessionsGauge struct {
	log      *slog.Logger
	last     map[domain.AgentHarness]int64
	reported time.Time
}

const staleSessionsEvery = 10 * time.Minute

func (g *staleSessionsGauge) observe(ctx context.Context, sessions sessionLifecycle) {
	if g.log == nil || time.Since(g.reported) < staleSessionsEvery {
		return
	}
	counts, err := sessions.CountStaleBinarySessions(ctx)
	if err != nil {
		return
	}
	g.reported = time.Now()
	for harness, previous := range g.last {
		if _, ok := counts[harness]; !ok && previous > 0 {
			counts[harness] = 0
		}
	}
	for harness, count := range counts {
		g.log.Info("harness stale sessions", "harness", string(harness), "sessions", count)
	}
	g.last = counts
}

// versionRefreshPolicy combines the kill switches with the user's setting.
func versionRefreshPolicy(ctx context.Context, cfg config.Config, settings versionRefreshSettings) sessionmanager.VersionRefreshPolicy {
	enabled := cfg.VersionRefresh && settings.VersionRefreshEnabled(ctx)
	return sessionmanager.VersionRefreshPolicy{
		Chats:     enabled,
		Terminals: enabled && cfg.TUIVersionRefresh,
		MinIdle:   cfg.VersionRefreshIdle,
	}
}

// managedHarnessRoot is where AO keeps versioned harness installs: under the
// AO data dir, like every other piece of AO state.
func managedHarnessRoot(cfg config.Config) string {
	if !cfg.ManagedHarnessInstalls || cfg.DataDir == "" {
		return ""
	}
	return filepath.Join(cfg.DataDir, "harnesses")
}

// reconciled reports a closed (or absent) startup-reconcile signal.
func reconciled(done <-chan struct{}) bool {
	if done == nil {
		return true
	}
	select {
	case <-done:
		return true
	default:
		return false
	}
}
