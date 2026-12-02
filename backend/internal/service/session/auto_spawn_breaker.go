package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// autoSpawnFailureLimit is how many automatic starts in a row may fail with
// the same error code for one launch configuration before automatic starts
// stop. A bad saved model, a missing login or an agent that exits at once
// fails identically every time, and tracker intake and schedules used to
// retry it every 15 seconds until the next occurrence.
const autoSpawnFailureLimit = 3

// A paused key admits one automatic probe after this cooldown.
const autoSpawnCooldown = 30 * time.Minute

// autoSpawnFailureSpacing is the least time between two failures that both
// count. Tracker intake starts every new issue in one loop, so one outage can
// fail several in a few milliseconds; those count once per poll. Schedules
// retry every 15s tick, so each of their failures still counts.
const autoSpawnFailureSpacing = 10 * time.Second

// automaticSpawn reports a start no person asked for just now: tracker intake
// (CreatedBy automation) or a schedule occurrence (AutomationRunID). Manual
// starts from the desktop, CLI or mobile, an automation's Run now
// (ManualStart), and agents running `ao spawn`, are never paused.
func automaticSpawn(cfg ports.SpawnConfig) bool {
	if cfg.ManualStart {
		return false
	}
	return cfg.AutomationRunID != nil || cfg.CreatedBy == domain.SessionCreatedByAutomation
}

type autoSpawnKey struct {
	project       domain.ProjectID
	automation    domain.AutomationID // empty for tracker intake
	harness       domain.AgentHarness
	model, effort string
	kind          domain.SessionKind
}

// sameLaunch reports whether two keys name one launch configuration,
// whichever automation (or tracker intake) started it.
func (k autoSpawnKey) sameLaunch(other autoSpawnKey) bool {
	k.automation, other.automation = "", ""
	return k == other
}

type autoSpawnStreak struct {
	code     string
	message  string
	count    int
	failedAt time.Time // the last failure that counted
	settings string    // the project's agent settings when the streak began
	pausedAt time.Time
	probing  bool
}

// autoSpawnBreaker counts consecutive automatic start failures.
// ponytail: in memory, so a daemon restart allows three more attempts;
// persist it if restart loops turn out to matter.
type autoSpawnBreaker struct {
	mu      sync.Mutex
	streaks map[autoSpawnKey]*autoSpawnStreak
}

// current returns key's streak, dropping it when the project's agent settings
// changed since it began: a new model or harness deserves a fresh try.
func (b *autoSpawnBreaker) current(key autoSpawnKey, settings string) *autoSpawnStreak {
	streak := b.streaks[key]
	if streak != nil && streak.settings != settings {
		delete(b.streaks, key)
		return nil
	}
	return streak
}

// autoSpawnAttempt pins admission identity through synchronous and async outcomes.
type autoSpawnAttempt struct {
	key       autoSpawnKey
	state     *autoSpawnStreak
	automatic bool
	settled   bool // guarded by the breaker mutex
	// clears holds, for a manual attempt, the streaks of its launch
	// configuration under its admitted settings. Its success ends only those,
	// and only if they were not replaced since.
	clears map[autoSpawnKey]*autoSpawnStreak
}
type autoSpawnAttemptKey struct{}

func autoSpawnAttemptFrom(ctx context.Context) *autoSpawnAttempt {
	attempt, _ := ctx.Value(autoSpawnAttemptKey{}).(*autoSpawnAttempt)
	return attempt
}

// begin admits an attempt, or refuses an automatic one with the pause in force.
func (b *autoSpawnBreaker) begin(key autoSpawnKey, settings string, automatic bool, now time.Time) (*autoSpawnAttempt, *domain.AutoSpawnPause) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.streaks == nil {
		b.streaks = map[autoSpawnKey]*autoSpawnStreak{}
	}
	if !automatic {
		attempt := &autoSpawnAttempt{key: key, clears: map[autoSpawnKey]*autoSpawnStreak{}}
		for other := range b.streaks {
			// Match first: current drops streaks whose settings differ, which
			// must never touch another project's or configuration's pause.
			if !other.sameLaunch(key) {
				continue
			}
			if streak := b.current(other, settings); streak != nil {
				attempt.clears[other] = streak
			}
		}
		return attempt, nil
	}
	streak := b.current(key, settings)
	if streak == nil {
		streak = &autoSpawnStreak{settings: settings}
		b.streaks[key] = streak
	}
	if !streak.pausedAt.IsZero() {
		if streak.probing || now.Before(streak.pausedAt.Add(autoSpawnCooldown)) {
			pause := streak.pause(key)
			return nil, &pause
		}
		streak.probing, streak.pausedAt = true, now
	}
	return &autoSpawnAttempt{key: key, state: streak, automatic: true}, nil
}

// finish ignores duplicate outcomes and outcomes from a replaced generation.
// An empty code is a success or a transient failure and clears this streak.
func (b *autoSpawnBreaker) finish(attempt *autoSpawnAttempt, code, message string, now time.Time) bool {
	if attempt == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if attempt.settled {
		return false
	}
	attempt.settled = true
	if !attempt.automatic {
		// A manual success proves the launch configuration works, so it ends the
		// pauses of tracker intake and every automation that shares it. Manual
		// failures never count.
		if code == "" {
			for key, streak := range attempt.clears {
				if b.streaks[key] == streak {
					delete(b.streaks, key)
				}
			}
		}
		return false
	}
	streak := b.streaks[attempt.key]
	if streak != attempt.state {
		return false
	}
	if code == "" {
		// Retire the identity so already-running old attempts cannot recreate
		// the streak after a successful start or transient recovery.
		delete(b.streaks, attempt.key)
		return false
	}
	if streak.code != code {
		streak.code, streak.count, streak.pausedAt = code, 0, time.Time{}
	}
	if streak.count > 0 && !streak.probing && now.Sub(streak.failedAt) < autoSpawnFailureSpacing {
		return false
	}
	streak.count++
	streak.failedAt = now
	streak.message = message
	if streak.probing || (streak.count >= autoSpawnFailureLimit && streak.pausedAt.IsZero()) {
		streak.probing = false
		streak.pausedAt = now
		return true
	}
	return false
}

// pauses lists the pauses in force for a project.
func (b *autoSpawnBreaker) pauses(project domain.ProjectID, settings string, now time.Time) []domain.AutoSpawnPause {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []domain.AutoSpawnPause
	for key := range b.streaks {
		if key.project != project {
			continue
		}
		if streak := b.current(key, settings); streak != nil && !streak.pausedAt.IsZero() && (streak.probing || now.Before(streak.pausedAt.Add(autoSpawnCooldown))) {
			out = append(out, streak.pause(key))
		}
	}
	return out
}

func (s *autoSpawnStreak) pause(key autoSpawnKey) domain.AutoSpawnPause {
	return domain.AutoSpawnPause{Harness: key.harness, Model: key.model, Effort: key.effort, Kind: string(key.kind), ErrorCode: s.code, Message: s.message, Failures: s.count, PausedAt: s.pausedAt}
}

// autoSpawnSettings fingerprints the project settings a start depends on:
// the default agent config and the per-role harness and agent config.
func autoSpawnSettings(project domain.ProjectRecord) string {
	settings, _ := json.Marshal([]any{project.Config.AgentConfig, project.Config.Worker, project.Config.Orchestrator})
	return string(settings)
}

func autoSpawnHarness(cfg ports.SpawnConfig, project domain.ProjectRecord) domain.AgentHarness {
	if cfg.Harness != "" {
		return cfg.Harness
	}
	if cfg.Kind == domain.KindOrchestrator {
		return project.Config.Orchestrator.Harness
	}
	return project.Config.Worker.Harness
}

// AutoSpawnPauses lists the automatic-start pauses in force for a project,
// for the project list the desktop reads.
func (s *Service) AutoSpawnPauses(ctx context.Context, project domain.ProjectRecord) []domain.AutoSpawnPause {
	return s.autoSpawns.pauses(domain.ProjectID(project.ID), autoSpawnSettings(project), s.now())
}

// spawnUnlessAutoPaused runs spawn, refusing an automatic start whose project
// launch configuration is paused, and keeps the breaker's counts.
func (s *Service) spawnUnlessAutoPaused(ctx context.Context, cfg ports.SpawnConfig, spawn func(context.Context) (domain.Session, int, int, error)) (domain.Session, int, int, error) {
	var attempt *autoSpawnAttempt
	if cfg.ProjectID != "" && s.store != nil {
		project, ok, err := s.store.GetProject(ctx, string(cfg.ProjectID))
		if err == nil && ok {
			harness := autoSpawnHarness(cfg, project)
			launch := cfg
			launch.Harness = harness
			tuning := sessionmanager.EffectiveSpawnAgentConfig(launch, project.Config)
			key := autoSpawnKey{project: cfg.ProjectID, automation: cfg.AutomationID, harness: harness, model: tuning.Model, effort: tuning.Effort, kind: cfg.Kind}
			var pause *domain.AutoSpawnPause
			attempt, pause = s.autoSpawns.begin(key, autoSpawnSettings(project), automaticSpawn(cfg), s.now())
			if pause != nil {
				// This message is the failed automation run's reason, so it says why.
				reason := strings.TrimSpace(pause.Message)
				if !strings.HasSuffix(reason, ".") {
					reason += "."
				}
				return domain.Session{}, 0, 0, refuseAt(errid.ServiceSessionAutoSpawnPausedCheckCauses, errid.ServiceSessionCauseAutoSpawnPaused, apierr.Conflict("AUTO_SPAWN_PAUSED",
					fmt.Sprintf("Automatic starts for this launch configuration are paused after %d failed starts: %s A probe is allowed after a 30-minute cooldown. Start this configuration manually to retry sooner.", pause.Failures, reason),
					map[string]any{"harness": string(harness), "model": key.model, "effort": key.effort, "errorCode": pause.ErrorCode}))
			}
			ctx = context.WithValue(ctx, autoSpawnAttemptKey{}, attempt)
		}
	}
	sess, promptBytes, systemPromptBytes, err := spawn(ctx)
	if err != nil || sess.ProvisionState != domain.SessionProvisionProvisioning {
		s.settleAutoSpawn(attempt, err == nil, err)
	}
	return sess, promptBytes, systemPromptBytes, err
}

// Settlement is in-memory and uses admission-time identity. It performs no
// blocking project lookup and cannot attach an old outcome to new settings.
func (s *Service) settleAutoSpawn(attempt *autoSpawnAttempt, ready bool, err error) {
	if attempt == nil {
		return
	}
	if ready {
		s.autoSpawns.finish(attempt, "", "", s.now())
		return
	}
	if !attempt.automatic {
		return
	}
	mapped := toSpawnAPIError(err)
	_, code := telemetrymeta.ErrorKindAndCode(mapped)
	// A refused start is not a new failure, and a cancelled one (client left,
	// session killed mid-start, daemon shutdown) is not a launch failure.
	if code == "AUTO_SPAWN_PAUSED" {
		return
	}
	if code == "SPAWN_CANCELLED" || errors.Is(err, context.Canceled) {
		s.autoSpawns.finish(attempt, "", "", s.now())
		return
	}
	// Every other failure counts, whatever its kind or code: a start that fails
	// the same way three times in a row is not going to start on the next
	// tick, and schedules retried RUNTIME_CREATE_FAILED every 15s all day.
	// A different code or a success breaks the streak, so a short blip that
	// does not repeat identically three times never pauses.
	// Most spawn errors wrap raw causes (git or setup output, paths), so the
	// pause names only the code unless the message was written for people.
	message := fmt.Sprintf("The agent could not be started (%s).", code)
	var apiErr *apierr.Error
	if errors.As(mapped, &apiErr) && autoSpawnReadableFailure(code) {
		message = apiErr.Message
	}
	if s.autoSpawns.finish(attempt, code, message, s.now()) && s.logger != nil {
		s.logger.Warn("session: automatic launch configuration paused", "project", attempt.key.project, "harness", attempt.key.harness, "code", code)
	}
}

// autoSpawnReadableFailure lists codes whose messages are written for people
// (a missing login, an unsupported model) and are safe to show in the pause.
func autoSpawnReadableFailure(code string) bool {
	switch code {
	case "UNSUPPORTED_MODEL", "UNSUPPORTED_EFFORT", "UNKNOWN_HARNESS", "AGENT_REQUIRED",
		"AGENT_BINARY_NOT_FOUND", "RUNTIME_PREREQUISITE_MISSING", "CHAT_PERMISSION_MODE_UNSUPPORTED",
		"SESSION_MODE_UNSUPPORTED", "CHAT_AUTH_REQUIRED", "AGENT_AUTH_REQUIRED", "TARGET_AGENT_UNAUTHORIZED",
		"CODEX_ACCOUNT_AUTH_UNVERIFIED", "AGENT_ACCOUNT_DEFAULT_UNUSABLE", "CHAT_DRIVER_INCOMPATIBLE",
		"SPAWN_TIMEOUT":
		return true
	default:
		return false
	}
}
