package session

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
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

// Stored streaks idle this long, or pauses this long past cooldown, are pruned.
const autoSpawnStaleAfter = 24 * time.Hour

const autoSpawnStoreTimeout = 5 * time.Second

const autoSpawnStoreRetry = 10 * time.Second

// The store keeps milliseconds, and the desktop keys pause acknowledgements on pausedAt.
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
	restored bool // read from the store and unchanged since
}

type autoSpawnStreakStore interface {
	ListAutoSpawnStreaks(ctx context.Context) ([]domain.AutoSpawnStreak, error)
	SaveAutoSpawnStreak(ctx context.Context, streak domain.AutoSpawnStreak) error
	DeleteAutoSpawnStreak(ctx context.Context, streak domain.AutoSpawnStreak) error
	PruneAutoSpawnStreaks(ctx context.Context, failedBefore, pausedBefore time.Time) error
}

// autoSpawnBreaker writes every change through to store, read once on first use.
type autoSpawnBreaker struct {
	mu      sync.Mutex
	streaks map[autoSpawnKey]*autoSpawnStreak
	store   autoSpawnStreakStore
	ctx     context.Context
	logger  *slog.Logger
	loaded  bool
	// Failed writes, retried later; starts never wait on a down store.
	unsaved      map[autoSpawnKey]*autoSpawnStreak
	undeleted    map[autoSpawnKey]bool
	retryAt      time.Time
	loadAt       time.Time
	manualClears []autoSpawnManualClear
}

type autoSpawnManualClear struct {
	key      autoSpawnKey
	settings string
}

func (c autoSpawnManualClear) covers(key autoSpawnKey, settings string) bool {
	return c.key.sameLaunch(key) && c.settings == settings
}

func (b *autoSpawnBreaker) load(ctx context.Context, now time.Time) {
	if b.streaks == nil {
		b.streaks = map[autoSpawnKey]*autoSpawnStreak{}
	}
	if b.store == nil || b.loaded || now.Before(b.loadAt) {
		return
	}
	if err := b.store.PruneAutoSpawnStreaks(ctx, now.Add(-autoSpawnStaleAfter), now.Add(-autoSpawnCooldown-autoSpawnStaleAfter)); err != nil {
		b.warn("prune", err)
	}
	rows, err := b.store.ListAutoSpawnStreaks(ctx)
	if err != nil {
		b.warn("load", err)
		b.loadAt = now.Add(autoSpawnStoreRetry)
		return
	}
	b.loaded = true
	clears := b.manualClears
	b.manualClears = nil
	for _, row := range rows {
		key := autoSpawnKey{project: row.ProjectID, automation: row.AutomationID, harness: row.Harness, model: row.Model, effort: row.Effort, kind: row.Kind}
		if live, ok := b.streaks[key]; ok {
			// Memory wins; ending it must still delete the row.
			live.stored = true
			continue
		}
		if b.undeleted[key] {
			continue // ended while its row could not be deleted; retry does it
		}
		if slices.ContainsFunc(clears, func(c autoSpawnManualClear) bool { return c.covers(key, row.Settings) }) {
			b.delete(ctx, key)
			continue
		}
		b.streaks[key] = &autoSpawnStreak{code: row.ErrorCode, message: row.Message, count: row.Failures, failedAt: row.FailedAt, settings: row.Settings, pausedAt: row.PausedAt, stored: true, restored: true}
	}
}

func (b *autoSpawnBreaker) retry(ctx context.Context, now time.Time) {
	if b.store == nil || len(b.unsaved)+len(b.undeleted) == 0 || now.Before(b.retryAt) {
		return
	}
	defer func() { b.retryAt = now.Add(autoSpawnStoreRetry) }()
	for key := range b.undeleted {
		if ctx.Err() != nil {
			return
		}
		b.delete(ctx, key)
	}
	for key, streak := range b.unsaved {
		if ctx.Err() != nil {
			return
		}
		if b.streaks[key] == streak {
			b.save(ctx, key, streak)
		} else {
			delete(b.unsaved, key)
		}
	}
}

// An in-flight probe is stored as a pause from its start, so a restart waits a full cooldown.
func (b *autoSpawnBreaker) save(ctx context.Context, key autoSpawnKey, streak *autoSpawnStreak) {
	if b.store == nil || key.agent { // agent streaks stay in memory
		return
	}
	streak.stored, streak.restored = true, false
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
	delete(b.unsaved, key)
	delete(b.undeleted, key)
}

func (b *autoSpawnBreaker) forget(ctx context.Context, key autoSpawnKey, streak *autoSpawnStreak) {
	delete(b.streaks, key)
	if b.store == nil || key.agent {
		return
	}
	delete(b.unsaved, key)
	if b.loaded && !streak.stored {
		return
	}
	b.delete(ctx, key)
}

func (b *autoSpawnBreaker) delete(ctx context.Context, key autoSpawnKey) {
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

// One deadline per operation; detached from cancellation so shutdown cannot drop a write.
func (b *autoSpawnBreaker) storeContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = b.ctx
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithTimeout(context.WithoutCancel(ctx), autoSpawnStoreTimeout)
}

func (b *autoSpawnBreaker) warn(op string, err error) {
	if b.logger != nil {
		b.logger.Warn("session: automatic start breaker store "+op+" failed", "err", err)
	}
}

// current returns key's streak, dropping it when the project's agent settings
// changed since it began: a new model or harness deserves a fresh try.
func (b *autoSpawnBreaker) current(ctx context.Context, key autoSpawnKey, settings string) *autoSpawnStreak {
	streak := b.streaks[key]
	if streak != nil && streak.settings != settings {
		b.forget(ctx, key, streak)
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
	clears   map[autoSpawnKey]*autoSpawnStreak
	unloaded bool
	settings string
}
type autoSpawnAttemptKey struct{}

func autoSpawnAttemptFrom(ctx context.Context) *autoSpawnAttempt {
	attempt, _ := ctx.Value(autoSpawnAttemptKey{}).(*autoSpawnAttempt)
	return attempt
}

// begin admits an attempt, or refuses an automatic one with the pause in force.
func (b *autoSpawnBreaker) begin(ctx context.Context, key autoSpawnKey, settings string, automatic bool, now time.Time) (*autoSpawnAttempt, *domain.AutoSpawnPause) {
	now = autoSpawnTime(now)
	b.mu.Lock()
	defer b.mu.Unlock()
	ctx, cancel := b.storeContext(ctx)
	defer cancel()
	b.load(ctx, now)
	b.retry(ctx, now)
	if !automatic {
		attempt := &autoSpawnAttempt{key: key, clears: map[autoSpawnKey]*autoSpawnStreak{}, unloaded: b.store != nil && !b.loaded, settings: settings}
		for other := range b.streaks {
			// Match first: current drops streaks whose settings differ, which
			// must never touch another project's or configuration's pause.
			if !other.sameLaunch(key) {
				continue
			}
			if streak := b.current(ctx, other, settings); streak != nil {
				attempt.clears[other] = streak
			}
		}
		return attempt, nil
	}
	streak := b.current(ctx, key, settings)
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
		b.save(ctx, key, streak)
	}
	return &autoSpawnAttempt{key: key, state: streak, automatic: true}, nil
}

// finish ignores duplicate outcomes and outcomes from a replaced generation.
// An empty code is a success or a transient failure and clears this streak.
func (b *autoSpawnBreaker) finish(ctx context.Context, attempt *autoSpawnAttempt, code, message string, now time.Time) bool {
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
	ctx, cancel := b.storeContext(ctx)
	defer cancel()
	b.retry(ctx, now)
	if !attempt.automatic {
		// A manual success proves the launch configuration works, so it ends the
		// pauses of tracker intake and every automation that shares it. Manual
		// failures never count.
		if code == "" {
			for key, streak := range attempt.clears {
				if b.streaks[key] == streak {
					b.forget(ctx, key, streak)
				}
			}
			if attempt.unloaded {
				b.clearUnseen(ctx, autoSpawnManualClear{key: attempt.key, settings: attempt.settings})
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
		b.forget(ctx, attempt.key, streak)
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
	b.save(ctx, attempt.key, streak)
	return paused
}

// clearUnseen ends stored streaks a manual attempt admitted before the store was read missed.
func (b *autoSpawnBreaker) clearUnseen(ctx context.Context, missed autoSpawnManualClear) {
	if !b.loaded {
		b.manualClears = append(b.manualClears, missed)
		return
	}
	for key, streak := range b.streaks {
		if streak.restored && missed.covers(key, streak.settings) {
			b.forget(ctx, key, streak)
		}
	}
}

// pauses lists the pauses in force for a project.
func (b *autoSpawnBreaker) pauses(ctx context.Context, project domain.ProjectID, settings string, now time.Time) []domain.AutoSpawnPause {
	now = autoSpawnTime(now)
	b.mu.Lock()
	defer b.mu.Unlock()
	ctx, cancel := b.storeContext(ctx)
	defer cancel()
	b.load(ctx, now)
	b.retry(ctx, now)
	var out []domain.AutoSpawnPause
	for key := range b.streaks {
		if key.project != project {
			continue
		}
		if streak := b.current(ctx, key, settings); streak != nil && !streak.pausedAt.IsZero() && (streak.probing || now.Before(streak.pausedAt.Add(autoSpawnCooldown))) {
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
	return s.autoSpawns.pauses(ctx, domain.ProjectID(project.ID), autoSpawnSettings(project), s.now())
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
			attempt, pause = s.autoSpawns.begin(ctx, key, autoSpawnSettings(project), automaticSpawn(cfg) || byAgent, s.now())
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
		s.settleAutoSpawn(ctx, attempt, err == nil, err)
	}
	return sess, promptBytes, systemPromptBytes, err
}

// Settlement uses admission-time identity and performs no project lookup.
func (s *Service) settleAutoSpawn(ctx context.Context, attempt *autoSpawnAttempt, ready bool, err error) {
	if attempt == nil {
		return
	}
	if ready {
		s.autoSpawns.finish(ctx, attempt, "", "", s.now())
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
		s.autoSpawns.finish(ctx, attempt, "", "", s.now())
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
	if s.autoSpawns.finish(ctx, attempt, code, message, s.now()) && s.logger != nil {
		s.logger.Warn("session: automatic launch configuration paused", "project", attempt.key.project, "harness", attempt.key.harness, "code", code)
	}
}

// agentSpawnPausable lists codes that mean the launch configuration itself
// cannot start, whatever the task: the agent, model, effort, mode, login or
// account. Retrying them with the same settings fails the same way.
func agentSpawnPausable(code string) bool {
	switch code {
	case "UNSUPPORTED_MODEL", "UNSUPPORTED_EFFORT", "UNKNOWN_HARNESS", "AGENT_REQUIRED",
		"AGENT_BINARY_NOT_FOUND", "CHAT_PERMISSION_MODE_UNSUPPORTED",
		"SESSION_MODE_UNSUPPORTED", "CHAT_AUTH_REQUIRED", "AGENT_AUTH_REQUIRED",
		"CODEX_ACCOUNT_AUTH_UNVERIFIED", "AGENT_ACCOUNT_DEFAULT_UNUSABLE", "CHAT_DRIVER_INCOMPATIBLE",
		ChatAgentUpdateRequiredCode, "STANDING_INSTRUCTIONS_UNSUPPORTED":
		return true
	default:
		return false
	}
}

// autoSpawnReadableFailure lists codes whose messages are written for people
// (a missing login, an unsupported model) and are safe to show in the pause.
func autoSpawnReadableFailure(code string) bool {
	switch code {
	case "UNSUPPORTED_MODEL", "UNSUPPORTED_EFFORT", "STANDING_INSTRUCTIONS_UNSUPPORTED", "UNKNOWN_HARNESS", "AGENT_REQUIRED",
		"AGENT_BINARY_NOT_FOUND", "CHAT_PERMISSION_MODE_UNSUPPORTED",
		"SESSION_MODE_UNSUPPORTED", "CHAT_AUTH_REQUIRED", "AGENT_AUTH_REQUIRED", "TARGET_AGENT_UNAUTHORIZED",
		"CODEX_ACCOUNT_AUTH_UNVERIFIED", "AGENT_ACCOUNT_DEFAULT_UNUSABLE", "CHAT_DRIVER_INCOMPATIBLE",
		ChatAgentUpdateRequiredCode, "SPAWN_TIMEOUT":
		return true
	default:
		return false
	}
}
