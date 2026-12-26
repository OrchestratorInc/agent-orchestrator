package session

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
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

// autoSpawnStaleAfter is how long a stored streak may sit unused before the
// next daemon start forgets it: a streak with no failure for this long, or a
// pause whose cooldown ended this long ago.
const autoSpawnStaleAfter = 24 * time.Hour

// autoSpawnStoreTimeout bounds one breaker store call. Store calls ignore the
// daemon's shutdown, so a start that shutdown cancels still clears its row.
const autoSpawnStoreTimeout = 5 * time.Second

// autoSpawnStoreRetry is the least time between two retries of store writes
// that failed, so a store that stays down cannot stall every spawn.
const autoSpawnStoreRetry = 10 * time.Second

// autoSpawnTime is now at the store's precision. The breaker stamps and
// compares only this, so a failure or pause read back after a restart is the
// same instant the daemon served before it: the desktop keys a pause's
// acknowledgement on its pausedAt.
func autoSpawnTime(now time.Time) time.Time {
	return now.Truncate(time.Millisecond)
}

// agentSpawnFailureWindow is the span an agent's identical
// launch-configuration failures must fall within to count as one streak.
const agentSpawnFailureWindow = 10 * time.Minute

// automaticSpawn reports a start no person asked for just now: tracker intake
// (CreatedBy automation) or a schedule occurrence (AutomationRunID). Manual
// starts from the desktop, CLI or mobile, and an automation's Run now
// (ManualStart), are never paused. Agents running `ao spawn` are paused only
// for launch-configuration failures (see agentSpawn).
func automaticSpawn(cfg ports.SpawnConfig) bool {
	if cfg.ManualStart {
		return false
	}
	return cfg.AutomationRunID != nil || cfg.CreatedBy == domain.SessionCreatedByAutomation
}

// agentSpawn reports a start an AO session asked for with `ao spawn`, or a
// daemon routine started for an orchestrator. Agents retry a failed spawn on
// their own, so a launch configuration that cannot start (an unsupported
// model, a missing login, an agent that is not installed) failed the same way
// again and again. The desktop never sends a parent session. Subagents are
// left out: they inherit their parent's model after admission, so a key built
// here could pause another parent's working subagents.
func agentSpawn(cfg ports.SpawnConfig) bool {
	return !cfg.ManualStart && !automaticSpawn(cfg) && cfg.ParentSessionID != "" && cfg.Kind != domain.KindSubagent
}

type autoSpawnKey struct {
	project       domain.ProjectID
	automation    domain.AutomationID // empty for tracker intake
	harness       domain.AgentHarness
	model, effort string
	kind          domain.SessionKind
	// agent separates agent spawns from intake and schedules: those pause on
	// any repeated failure, which must not stop an agent's other work.
	agent bool
}

// sameLaunch reports whether two keys name one launch configuration,
// whichever automation, tracker intake or agent started it.
func (k autoSpawnKey) sameLaunch(other autoSpawnKey) bool {
	k.automation, other.automation = "", ""
	k.agent, other.agent = false, false
	return k == other
}

type autoSpawnStreak struct {
	code     string
	message  string
	count    int
	failedAt time.Time // the last failure that counted
	firstAt  time.Time // the first failure that counted in this streak
	settings string    // the project's agent settings when the streak began
	pausedAt time.Time
	probing  bool
	stored   bool // a row may exist in the store
}

// autoSpawnStreakStore keeps streaks across daemon restarts. The SQLite store
// implements it; service tests over a fake store run in memory only.
type autoSpawnStreakStore interface {
	ListAutoSpawnStreaks(ctx context.Context) ([]domain.AutoSpawnStreak, error)
	SaveAutoSpawnStreak(ctx context.Context, streak domain.AutoSpawnStreak) error
	DeleteAutoSpawnStreak(ctx context.Context, streak domain.AutoSpawnStreak) error
	PruneAutoSpawnStreaks(ctx context.Context, failedBefore, pausedBefore time.Time) error
}

// autoSpawnBreaker counts consecutive automatic start failures. The map is
// the working copy; with a store, it is read from the store on first use and
// every change is written through, so a daemon restart neither forgets a
// pause nor grants three more attempts.
type autoSpawnBreaker struct {
	mu      sync.Mutex
	streaks map[autoSpawnKey]*autoSpawnStreak
	store   autoSpawnStreakStore
	ctx     context.Context
	logger  *slog.Logger
	loaded  bool
	// unsaved holds streaks whose last save failed, and undeleted the keys
	// whose row may still exist after a failed delete. Both are retried on
	// later breaker activity, at most once per autoSpawnStoreRetry, so the
	// store catches up with memory once it recovers. Starts are never refused
	// because the store is down.
	unsaved   map[autoSpawnKey]*autoSpawnStreak
	undeleted map[autoSpawnKey]bool
	retryAt   time.Time
}

// load reads the stored streaks once, after forgetting stale ones. A failed
// read is retried on the next call; until then the breaker runs in memory.
func (b *autoSpawnBreaker) load(now time.Time) {
	if b.streaks == nil {
		b.streaks = map[autoSpawnKey]*autoSpawnStreak{}
	}
	if b.store == nil || b.loaded {
		return
	}
	ctx, cancel := b.storeContext()
	defer cancel()
	if err := b.store.PruneAutoSpawnStreaks(ctx, now.Add(-autoSpawnStaleAfter), now.Add(-autoSpawnCooldown-autoSpawnStaleAfter)); err != nil {
		b.warn("prune", err)
	}
	rows, err := b.store.ListAutoSpawnStreaks(ctx)
	if err != nil {
		b.warn("load", err)
		return
	}
	b.loaded = true
	for _, row := range rows {
		key := autoSpawnKey{project: row.ProjectID, automation: row.AutomationID, harness: row.Harness, model: row.Model, effort: row.Effort, kind: row.Kind}
		if live, ok := b.streaks[key]; ok {
			// Changed in memory while the store was unreadable. Memory wins, and
			// its row exists, so ending the live streak deletes that row.
			live.stored = true
			continue
		}
		if b.undeleted[key] {
			continue // ended while its row could not be deleted; retry does it
		}
		b.streaks[key] = &autoSpawnStreak{code: row.ErrorCode, message: row.Message, count: row.Failures, failedAt: row.FailedAt, settings: row.Settings, pausedAt: row.PausedAt, stored: true}
	}
}

// retry repeats store writes that failed, if any are due.
func (b *autoSpawnBreaker) retry(now time.Time) {
	if b.store == nil || len(b.unsaved)+len(b.undeleted) == 0 || now.Before(b.retryAt) {
		return
	}
	b.retryAt = now.Add(autoSpawnStoreRetry)
	for key := range b.undeleted {
		b.delete(key)
	}
	for key, streak := range b.unsaved {
		if b.streaks[key] == streak {
			b.save(key, streak) // the latest live state
		} else {
			delete(b.unsaved, key) // replaced or ended since
		}
	}
}

// save writes key's streak through to the store. An in-flight probe is stored
// as a pause that began when the probe did: a restart mid-probe loses the
// probe, and the next one waits a full cooldown.
func (b *autoSpawnBreaker) save(key autoSpawnKey, streak *autoSpawnStreak) {
	// Agent-originated starts use a separate in-memory breaker. The durable
	// key below describes tracker intake and schedules only.
	if b.store == nil || key.agent {
		return
	}
	streak.stored = true
	ctx, cancel := b.storeContext()
	defer cancel()
	if err := b.store.SaveAutoSpawnStreak(ctx, domain.AutoSpawnStreak{
		ProjectID: key.project, AutomationID: key.automation, Harness: key.harness, Model: key.model, Effort: key.effort, Kind: key.kind,
		Settings: streak.settings, ErrorCode: streak.code, Message: streak.message, Failures: streak.count, FailedAt: streak.failedAt, PausedAt: streak.pausedAt,
	}); err != nil {
		b.warn("save", err)
		if b.unsaved == nil {
			b.unsaved = map[autoSpawnKey]*autoSpawnStreak{}
		}
		b.unsaved[key] = streak
		return
	}
	// The row now holds this streak, so an older pending delete is moot.
	delete(b.unsaved, key)
	delete(b.undeleted, key)
}

// forget drops key's streak, from the store too when it was written there or
// the store has not been read yet.
func (b *autoSpawnBreaker) forget(key autoSpawnKey, streak *autoSpawnStreak) {
	delete(b.streaks, key)
	// Agent-originated starts use a separate in-memory breaker. The durable
	// key below describes tracker intake and schedules only.
	if b.store == nil || key.agent {
		return
	}
	delete(b.unsaved, key)
	// Before the store is read, a row may exist for any key.
	if b.loaded && !streak.stored {
		return
	}
	b.delete(key)
}

// delete removes key's row, keeping it in undeleted until a delete succeeds
// or a later save replaces the row.
func (b *autoSpawnBreaker) delete(key autoSpawnKey) {
	ctx, cancel := b.storeContext()
	defer cancel()
	if err := b.store.DeleteAutoSpawnStreak(ctx, domain.AutoSpawnStreak{ProjectID: key.project, AutomationID: key.automation, Harness: key.harness, Model: key.model, Effort: key.effort, Kind: key.kind}); err != nil {
		b.warn("delete", err)
		if b.undeleted == nil {
			b.undeleted = map[autoSpawnKey]bool{}
		}
		b.undeleted[key] = true
		return
	}
	delete(b.undeleted, key)
}

// storeContext keeps the daemon context's values but not its cancellation.
func (b *autoSpawnBreaker) storeContext() (context.Context, context.CancelFunc) {
	ctx := context.Background()
	if b.ctx != nil {
		ctx = context.WithoutCancel(b.ctx)
	}
	return context.WithTimeout(ctx, autoSpawnStoreTimeout)
}

func (b *autoSpawnBreaker) warn(op string, err error) {
	if b.logger != nil {
		b.logger.Warn("session: automatic start breaker store "+op+" failed", "err", err)
	}
}

// current returns key's streak, dropping it when the project's agent settings
// changed since it began: a new model or harness deserves a fresh try.
func (b *autoSpawnBreaker) current(key autoSpawnKey, settings string) *autoSpawnStreak {
	streak := b.streaks[key]
	if streak != nil && streak.settings != settings {
		b.forget(key, streak)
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
	now = autoSpawnTime(now)
	b.mu.Lock()
	defer b.mu.Unlock()
	b.load(now)
	b.retry(now)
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
		b.save(key, streak)
	}
	return &autoSpawnAttempt{key: key, state: streak, automatic: true}, nil
}

// finish ignores duplicate outcomes and outcomes from a replaced generation.
// An empty code is a success or a transient failure and clears this streak.
func (b *autoSpawnBreaker) finish(attempt *autoSpawnAttempt, code, message string, now time.Time) bool {
	if attempt == nil {
		return false
	}
	now = autoSpawnTime(now)
	b.mu.Lock()
	defer b.mu.Unlock()
	if attempt.settled {
		return false
	}
	attempt.settled = true
	b.retry(now)
	if !attempt.automatic {
		// A manual success proves the launch configuration works, so it ends the
		// pauses of tracker intake and every automation that shares it. Manual
		// failures never count.
		if code == "" {
			for key, streak := range attempt.clears {
				if b.streaks[key] == streak {
					b.forget(key, streak)
				}
			}
		}
		return false
	}
	streak := b.streaks[attempt.key]
	if streak != attempt.state {
		return false
	}
	// An agent's spawn can fail for its own task (a branch that exists, a
	// workspace that could not be set up). Only failures of the launch
	// configuration itself count; any other outcome ends the streak.
	if code == "" || attempt.key.agent && !agentSpawnPausable(code) {
		// Retire the identity so already-running old attempts cannot recreate
		// the streak after a successful start or transient recovery.
		b.forget(attempt.key, streak)
		return false
	}
	if streak.code != code {
		streak.code, streak.count, streak.pausedAt = code, 0, time.Time{}
	}
	if attempt.key.agent && streak.pausedAt.IsZero() && streak.count > 0 && now.Sub(streak.firstAt) > agentSpawnFailureWindow {
		streak.count = 0
	}
	if streak.count > 0 && !streak.probing && now.Sub(streak.failedAt) < autoSpawnFailureSpacing {
		return false
	}
	streak.count++
	if streak.count == 1 {
		streak.firstAt = now
	}
	streak.failedAt = now
	streak.message = message
	paused := streak.probing || (streak.count >= autoSpawnFailureLimit && streak.pausedAt.IsZero())
	if paused {
		streak.probing = false
		streak.pausedAt = now
	}
	b.save(attempt.key, streak)
	return paused
}

// pauses lists the pauses in force for a project.
func (b *autoSpawnBreaker) pauses(project domain.ProjectID, settings string, now time.Time) []domain.AutoSpawnPause {
	now = autoSpawnTime(now)
	b.mu.Lock()
	defer b.mu.Unlock()
	b.load(now)
	b.retry(now)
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
			byAgent := agentSpawn(cfg)
			key := autoSpawnKey{project: cfg.ProjectID, automation: cfg.AutomationID, harness: harness, model: tuning.Model, effort: tuning.Effort, kind: cfg.Kind, agent: byAgent}
			var pause *domain.AutoSpawnPause
			attempt, pause = s.autoSpawns.begin(key, autoSpawnSettings(project), automaticSpawn(cfg) || byAgent, s.now())
			if pause != nil && byAgent {
				// The agent reads this, so it says what to fix and not to retry.
				return domain.Session{}, 0, 0, apierr.Conflict("AUTO_SPAWN_PAUSED",
					fmt.Sprintf("Spawns with this agent, model and effort are paused after %d identical failed starts: %s Do not retry it: tell the user what to fix, or spawn with a different agent or model. A retry is allowed after a 30-minute cooldown, or as soon as the user starts this configuration themselves.", pause.Failures, pause.Message),
					map[string]any{"harness": string(harness), "model": key.model, "effort": key.effort, "errorCode": pause.ErrorCode})
			}
			if pause != nil {
				// This message is the failed automation run's reason, so it says why.
				return domain.Session{}, 0, 0, apierr.Conflict("AUTO_SPAWN_PAUSED",
					fmt.Sprintf("Automatic starts for this launch configuration are paused after %d failed starts: %s A probe is allowed after a 30-minute cooldown. Start this configuration manually to retry sooner.", pause.Failures, pause.Message),
					map[string]any{"harness": string(harness), "model": key.model, "effort": key.effort, "errorCode": pause.ErrorCode})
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

// Settlement uses admission-time identity. It performs no project lookup and
// cannot attach an old outcome to new settings; it only writes the changed
// streak through to the store.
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
		message = strings.TrimSpace(apiErr.Message)
		if !strings.HasSuffix(message, ".") {
			message += "."
		}
	}
	if s.autoSpawns.finish(attempt, code, message, s.now()) && s.logger != nil {
		s.logger.Warn("session: automatic launch configuration paused", "project", attempt.key.project, "harness", attempt.key.harness, "code", code)
	}
}

// agentSpawnPausable lists codes that mean the launch configuration itself
// cannot start, whatever the task: the agent, model, effort, mode, login or
// account. Retrying them with the same settings fails the same way.
func agentSpawnPausable(code string) bool {
	switch code {
	case "UNSUPPORTED_MODEL", "UNSUPPORTED_EFFORT", "UNKNOWN_HARNESS", "AGENT_REQUIRED",
		"AGENT_BINARY_NOT_FOUND", "RUNTIME_PREREQUISITE_MISSING", "CHAT_PERMISSION_MODE_UNSUPPORTED",
		"SESSION_MODE_UNSUPPORTED", "CHAT_AUTH_REQUIRED", "AGENT_AUTH_REQUIRED",
		"CODEX_ACCOUNT_AUTH_UNVERIFIED", "AGENT_ACCOUNT_DEFAULT_UNUSABLE", "CHAT_DRIVER_INCOMPATIBLE":
		return true
	default:
		return false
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
