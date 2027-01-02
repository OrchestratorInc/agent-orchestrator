package session

import (
	"context"
	"encoding/json"
	"fmt"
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
	mode          domain.SessionMode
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
}

// autoSpawnBreaker counts consecutive automatic start failures.
// ponytail: in memory, so a daemon restart allows three more attempts;
// persist it if restart loops turn out to matter.
type autoSpawnBreaker struct {
	mu      sync.Mutex
	streaks map[autoSpawnKey]*autoSpawnStreak
	// fallbacks holds when each Chat key's last default-mode start fell back
	// to Terminal. For a cooldown after that, such starts launch in Terminal
	// and are admitted as that launch; after it, or once the project's agent
	// settings change, Chat is tried again.
	fallbacks map[autoSpawnKey]autoSpawnFallback
}

type autoSpawnFallback struct {
	at       time.Time
	settings string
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
	// settings and trace let settlement move the outcome to the mode the
	// manager actually launched, when a default Chat start fell back.
	settings string
	trace    *sessionmanager.SpawnTrace
	implicit bool // runs in Chat only because Chat is the default
	// fallback and fallbackClears are the Terminal launch's streak and, for a
	// manual attempt, its clears, pinned at admission so a fallback outcome
	// settles against that generation only.
	fallback       *autoSpawnStreak
	fallbackClears map[autoSpawnKey]*autoSpawnStreak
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
		attempt := &autoSpawnAttempt{key: key, settings: settings}
		b.collectClears(attempt)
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
	return &autoSpawnAttempt{key: key, state: streak, automatic: true, settings: settings}, nil
}

func (b *autoSpawnBreaker) collectClears(attempt *autoSpawnAttempt) {
	attempt.clears = map[autoSpawnKey]*autoSpawnStreak{}
	for other, streak := range b.streaks {
		if other.sameLaunch(attempt.key) && streak.settings == attempt.settings {
			attempt.clears[other] = streak
		}
	}
}

// pinFallback records, at admission, the Terminal launch a default Chat
// start becomes if the manager falls back. It never replaces a streak of other
// settings, which may be newer than this attempt's; the outcome is then ignored.
func (b *autoSpawnBreaker) pinFallback(attempt *autoSpawnAttempt) {
	b.mu.Lock()
	defer b.mu.Unlock()
	terminal := *attempt
	terminal.key.mode = domain.SessionModeTUI
	if !attempt.automatic {
		b.collectClears(&terminal)
		attempt.fallbackClears = terminal.clears
		return
	}
	streak := b.streaks[terminal.key]
	if streak == nil {
		streak = &autoSpawnStreak{settings: attempt.settings}
		b.streaks[terminal.key] = streak
	} else if streak.settings != attempt.settings {
		streak = &autoSpawnStreak{settings: attempt.settings}
	}
	attempt.fallback = streak
}

// relaunch moves an unsettled default Chat attempt that fell back to Terminal
// onto the Terminal launch pinned at admission, so it counts as, and
// recovers, that launch. It is not refused: the start already ran.
func (b *autoSpawnBreaker) relaunch(attempt *autoSpawnAttempt, mode domain.SessionMode, now time.Time) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if attempt.settled || !attempt.implicit || mode != domain.SessionModeTUI || attempt.key.mode == mode {
		return
	}
	if attempt.state != nil && attempt.state.probing && b.streaks[attempt.key] == attempt.state {
		// The probe never reached its own mode, so the pause starts a new cooldown.
		attempt.state.probing = false
	}
	if b.fallbacks == nil {
		b.fallbacks = map[autoSpawnKey]autoSpawnFallback{}
	}
	b.fallbacks[attempt.key] = autoSpawnFallback{at: now, settings: attempt.settings}
	attempt.key.mode = mode
	attempt.state, attempt.clears = attempt.fallback, attempt.fallbackClears
}

func (b *autoSpawnBreaker) fallsBack(key autoSpawnKey, settings string, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	fallback, ok := b.fallbacks[key]
	if ok && !now.Before(fallback.at.Add(autoSpawnCooldown)) {
		delete(b.fallbacks, key)
		return false
	}
	return ok && fallback.settings == settings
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
			for key := range b.fallbacks {
				if key.sameLaunch(attempt.key) {
					delete(b.fallbacks, key)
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
		delete(b.streaks, attempt.key)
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
func (s *Service) spawnUnlessAutoPaused(ctx context.Context, cfg ports.SpawnConfig, spawn func(context.Context, ports.SpawnConfig) (domain.Session, int, int, error)) (domain.Session, int, int, error) {
	var attempt *autoSpawnAttempt
	if cfg.ProjectID != "" && s.store != nil {
		project, ok, err := s.store.GetProject(ctx, string(cfg.ProjectID))
		if err == nil && ok {
			harness := autoSpawnHarness(cfg, project)
			launch := cfg
			launch.Harness = harness
			tuning := sessionmanager.EffectiveSpawnAgentConfig(launch, project.Config)
			byAgent := agentSpawn(cfg)
			requested := requestedSpawnMode(cfg.RequestedMode, harness)
			key := autoSpawnKey{project: cfg.ProjectID, automation: cfg.AutomationID, harness: harness, model: tuning.Model, effort: tuning.Effort, kind: cfg.Kind, mode: s.autoSpawnMode(ctx, cfg.Kind, requested), agent: byAgent}
			implicit := s.implicitChat(ctx, cfg.Kind, requested, key.mode)
			// A default-mode start whose Chat is known to fall back launches in
			// Terminal, so admission and launch use one mode.
			terminal := implicit && s.autoSpawns.fallsBack(key, autoSpawnSettings(project), s.now())
			var pause *domain.AutoSpawnPause
			if !terminal {
				attempt, pause = s.autoSpawns.begin(key, autoSpawnSettings(project), automaticSpawn(cfg) || byAgent, s.now())
				terminal = pause != nil && implicit && chatFallbackCode(pause.ErrorCode)
			}
			if terminal {
				key.mode = domain.SessionModeTUI
				cfg.RequestedMode = domain.SessionModeTUI
				attempt, pause = s.autoSpawns.begin(key, autoSpawnSettings(project), automaticSpawn(cfg) || byAgent, s.now())
			}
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
			if implicit && !terminal {
				attempt.implicit = true
				s.autoSpawns.pinFallback(attempt)
			}
			ctx = context.WithValue(ctx, autoSpawnAttemptKey{}, attempt)
		}
	}
	sess, promptBytes, systemPromptBytes, err := spawn(ctx, cfg)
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
	s.autoSpawns.relaunch(attempt, attempt.trace.Facts().Mode, s.now())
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
	if code == "CHAT_DRIVER_UNAVAILABLE" && chatHostStartFailure(err) {
		code = "CHAT_HOST_START_FAILED"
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
		if code == "CHAT_DRIVER_UNAVAILABLE" {
			_, detail, _ := strings.Cut(message, ports.ErrChatDriverUnavailable.Error()+": ")
			message = strings.TrimSuffix("The agent's chat connector is not available: "+detail, ": ")
		}
		if !strings.HasSuffix(message, ".") {
			message += "."
		}
	}
	if s.autoSpawns.finish(attempt, code, message, s.now()) && s.logger != nil {
		s.logger.Warn("session: automatic launch configuration paused", "project", attempt.key.project, "harness", attempt.key.harness, "code", code)
	}
}

// autoSpawnMode is the mode the start will run in, so a Chat launch that keeps
// failing never pauses the same agent's Terminal starts.
func (s *Service) autoSpawnMode(ctx context.Context, kind domain.SessionKind, requested domain.SessionMode) domain.SessionMode {
	if resolver, ok := s.manager.(interface {
		ResolveSessionMode(context.Context, domain.SessionKind, domain.SessionMode) domain.SessionMode
	}); ok {
		return resolver.ResolveSessionMode(ctx, kind, requested)
	}
	return domain.NormalizeSessionMode(requested)
}

// requestedSpawnMode applies Spawn's override for a Chat-only harness, which
// runs in Chat unless Terminal was asked for (Spawn refuses that).
func requestedSpawnMode(requested domain.SessionMode, harness domain.AgentHarness) domain.SessionMode {
	if harness.ChatOnly() && requested != domain.SessionModeTUI {
		return domain.SessionModeChat
	}
	return requested
}

// implicitChat reports a start that runs in Chat only because Chat is the
// default. V2 orchestrators always run in Chat, so they are left out.
func (s *Service) implicitChat(ctx context.Context, kind domain.SessionKind, requested, mode domain.SessionMode) bool {
	if mode != domain.SessionModeChat || requested.Valid() {
		return false
	}
	resolver, ok := s.manager.(interface {
		ChatOnlyOrchestrator(context.Context, domain.SessionKind) bool
	})
	return !ok || !resolver.ChatOnlyOrchestrator(ctx, kind)
}

// chatFallbackCode lists the Chat failures after which a start that did not ask
// for Chat falls back to Terminal (see the manager's Chat preflight).
func chatFallbackCode(code string) bool {
	switch code {
	case "SESSION_MODE_UNSUPPORTED", "CHAT_DRIVER_UNAVAILABLE", "CHAT_DRIVER_INCOMPATIBLE", "CHAT_AUTH_REQUIRED":
		return true
	default:
		return false
	}
}

// chatHostStartFailure reports a CHAT_DRIVER_UNAVAILABLE from starting this
// session's own chat host (its workdir or host process), not from the agent's
// connector, so it never counts toward an agent's launch-configuration pause.
func chatHostStartFailure(err error) bool {
	var cause interface{ FailureCause() string }
	return errors.As(err, &cause) && cause.FailureCause() == "host_failed"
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
		"CHAT_DRIVER_UNAVAILABLE", ChatAgentUpdateRequiredCode, "STANDING_INSTRUCTIONS_UNSUPPORTED":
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
		"CHAT_DRIVER_UNAVAILABLE", ChatAgentUpdateRequiredCode, "SPAWN_TIMEOUT":
		return true
	default:
		return false
	}
}
