// Package lifecycle implements the synchronous reducer that writes durable
// session lifecycle facts. It deliberately keeps the session model small:
// activity_state plus an is_terminated bit are the only persisted status-like
// facts on the session row.
package lifecycle

import (
	"context"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/reqid"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionguard"
)

type sessionStore interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	UpdateSession(ctx context.Context, rec domain.SessionRecord) error
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	// UpdateSessionFromActivitySignal is a narrow, owner-generation-fenced
	// write. It returns false when a concurrent lifecycle/controller boundary
	// made the reducer's previously read session stale.
	UpdateSessionFromActivitySignal(ctx context.Context, rec domain.SessionRecord, expectedRevision int64) (bool, error)
	// UpdateSessionArtifactOutput is a narrow write touching only
	// artifact_dir and session_output_type. ReconcileSessionOutputType uses
	// it instead of a read-modify-write UpdateSession so a stale in-memory
	// read can never replay is_terminated, activity, runtime identity, or
	// preview state backwards over a newer concurrent write.
	UpdateSessionArtifactOutput(ctx context.Context, id domain.SessionID, artifactDir string, outputType domain.SessionOutputType) (bool, error)
	// ListSessions returns every session in a project. The dispatcher reads it
	// to resolve the current orchestrator at delivery time.
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	// ListPRsBySession returns every PR row tracked for the session. The
	// reducer reads it to apply the multi-PR completion rule (terminate only
	// when no open PR remains and at least one merged) and to suppress
	// merge-conflict nudges on PRs stacked behind an open parent.
	ListPRsBySession(ctx context.Context, id domain.SessionID) ([]domain.PullRequest, error)
	GetPR(ctx context.Context, prURL string) (domain.PullRequest, bool, error)
	// ListPRReviews and ListPRComments return the effective rows committed by
	// the SCM observer, including each item's preserved injection decision.
	ListPRReviews(ctx context.Context, prURL string) ([]domain.PullRequestReview, error)
	ListPRComments(ctx context.Context, prURL string) ([]domain.PullRequestComment, error)
	// GetPRLastNudgeSignature / UpdatePRLastNudgeSignature persist the
	// reaction-dedup map so nudges survive a daemon restart.
	GetPRLastNudgeSignature(ctx context.Context, prURL string) (string, error)
	UpdatePRLastNudgeSignature(ctx context.Context, prURL, payload string) error
}

type semanticDeliveryActivityStore interface {
	UpdateSessionFromActivitySignalAndAcceptSemanticDelivery(
		context.Context,
		domain.SessionRecord,
		int64,
		string,
	) (bool, error)
}

// controllerEpochStore is the atomic persistence primitive used by
// CommitControllerEpoch. It stays optional on the broad lifecycle store so
// focused reducer fakes do not need controller-transition methods; production
// SQLite implements it.
type controllerEpochStore interface {
	CommitSessionControllerEpoch(
		context.Context,
		domain.SessionID,
		domain.SessionMode,
		domain.SessionMode,
		string,
		time.Time,
	) (bool, error)
	CommitSessionControllerEpochArchivedChat(
		context.Context,
		domain.SessionID,
		domain.SessionMode,
		domain.SessionMode,
		string,
		time.Time,
	) (bool, error)
	RestoreSessionControllerEpoch(
		context.Context,
		domain.SessionID,
		domain.SessionMode,
		domain.SessionMode,
		string,
		time.Time,
	) (bool, error)
}

// interfaceTransitionReader lets the activity reducer reject ownerless TUI
// callbacks while an interface handoff is restoring that controller. It stays
// optional so focused reducer fakes do not need the transition saga surface.
type interfaceTransitionReader interface {
	GetActiveSessionInterfaceTransition(
		context.Context,
		domain.SessionID,
	) (domain.SessionInterfaceTransition, bool, error)
}

// chatSpawnStore commits the lifecycle facts and the provider boundary in one
// transaction. A fresh provider must never become the durable session owner
// while the conversation head still names the provider it replaced.
type chatSpawnStore interface {
	CommitChatSpawn(context.Context, domain.SessionRecord, domain.ConversationBranch) error
}

// preparedChatSpawnStore extends the atomic Chat publication boundary with
// native-history projection. The callback runs on the same SQLite transaction
// after the provider boundary and generation are staged, but before the live
// session record is published. It remains optional for focused lifecycle fakes.
type preparedChatSpawnStore interface {
	CommitChatSpawnPrepared(
		context.Context,
		domain.SessionRecord,
		domain.ConversationBranch,
		*domain.ChatProviderHandoff,
		func(context.Context) error,
	) error
}

// notificationSink is the optional lifecycle-to-notification-producer boundary.
type notificationSink interface {
	Notify(ctx context.Context, intent ports.NotificationIntent) error
	// Resolve closes notifications whose underlying issue went away. It is the
	// only way a notification leaves the unresolved list: there is no manual
	// user-facing resolve action.
	Resolve(ctx context.Context, res ports.NotificationResolution) error
}

// projectConfigLoader resolves a project's config so MarkTerminated can check
// the ContainerReap opt-out before reaping. A load failure must not fall
// through to reaping - see ports.ContainerReaper below.
type projectConfigLoader interface {
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
}

type sessionTerminator interface {
	KillMerged(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner) (bool, error)
	HoldsArchive(ctx context.Context, id domain.SessionID) bool
}

type mergedKillGuard interface {
	KillMergedIf(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner, allow func(context.Context, domain.SessionRecord) (bool, error)) (bool, error)
}

// reviewThreadReader re-reads an observed PR's review threads from its
// provider. The SCM observer implements it.
type reviewThreadReader interface {
	ReviewThreads(ctx context.Context, o ports.SCMObservation) (ports.SCMReviewObservation, error)
}

type sessionUsageFinalizer interface {
	FinalizeSession(
		ctx context.Context,
		id domain.SessionID,
		expectedRuntimeLaunchID string,
		expectedSessionRevision int64,
	) error
}

type sessionUsageReactivator interface {
	ReactivateSession(ctx context.Context, id domain.SessionID, expectedRuntimeLaunchID string) error
}

type sessionOperationGate interface {
	SessionMutationInProgress(id domain.SessionID) bool
}

type pendingLaunch struct {
	launchID string
	ready    chan struct{}
}

// Option customizes a Manager.
type Option func(*Manager)

// WithNotificationSink wires lifecycle notification intents to a write-side producer.
func WithNotificationSink(sink notificationSink) Option {
	return func(m *Manager) { m.notifications = sink }
}

// WithDeliveryTelemetry reports ao.sessions.ended for the terminations lifecycle
// itself decides (runtime death, merge and issue-close teardown).
func WithDeliveryTelemetry(r *deliverytelemetry.Recorder) Option {
	return func(m *Manager) { m.delivery = r }
}

// WithTelemetry wires lifecycle activity transitions to the shared telemetry sink.
func WithTelemetry(sink ports.EventSink) Option {
	return func(m *Manager) { m.telemetry = sink }
}

// WithPromptReporting wires which agents report prompts typed in their terminal; unset is none.
func WithPromptReporting(reports func(domain.AgentHarness) bool) Option {
	return func(m *Manager) { m.reportsPrompts = reports }
}

// WithDataDir supplies AO's data directory so ReconcileSessionOutputType can
// derive a session's artifact directory when its stored value is empty (a
// row created before that column existed).
func WithDataDir(dir string) Option {
	return func(m *Manager) { m.dataDir = dir }
}

// WithContainerReaper wires the container leg of #2652: MarkTerminated will
// force-remove the terminated session's ao.session-labeled Docker containers,
// unless the project opts out via ProjectConfig.ContainerReap.Disabled.
func WithContainerReaper(reaper ports.ContainerReaper, projects projectConfigLoader) Option {
	return func(m *Manager) {
		m.containers = reaper
		m.projects = projects
	}
}

// WithActiveSteering supplies the adapter-provided active-turn steering
// capability (see ports.ActiveTurnSteerer). Without it the reducer assumes no
// harness can be steered mid-turn.
func WithActiveSteering(pred func(domain.AgentHarness) bool) Option {
	return func(m *Manager) {
		if pred != nil {
			m.steerActive = pred
		}
	}
}

// WithStartupSignalGate supplies the adapter capability predicate used to
// suppress reaction writes until a TUI's first startup-ready hook arrives.
func WithStartupSignalGate(pred func(domain.AgentHarness) bool) Option {
	return func(m *Manager) {
		if pred != nil {
			m.startupSignalGatesInput = pred
		}
	}
}

// WithUrgentNudgeGate supplies the adapter capability predicate that decides
// whether an urgent (merge-conflict) nudge may reach a session at a
// waiting_input prompt: true only for harnesses that report a permission dialog
// as blocked rather than as waiting_input. Without it the reducer treats every
// waiting_input prompt as a possible masked decision and withholds the urgent
// nudge until the session is active or idle.
func WithUrgentNudgeGate(pred func(domain.AgentHarness) bool) Option {
	return func(m *Manager) {
		if pred != nil {
			m.urgentNudgeWaitingInputSafe = pred
		}
	}
}

// Manager reduces runtime, activity, spawn, and termination observations into durable session facts.
// It also owns agent nudges caused by PR observations, including merge-conflict, CI-failure, and review-feedback prompts.
type Manager struct {
	store sessionStore
	// reconcileMu serializes ReconcileSessionOutputType calls so an older scan
	// can never persist over a newer one. It is separate from mu, so a slow
	// artifact walk never blocks lifecycle mutations.
	reconcileMu sync.Mutex
	// guard is the shared pane-write primitive every reaction nudge goes
	// through (see sessionguard). Nil when no messenger was wired: reaction
	// nudges become no-ops but the reducer still runs.
	guard         *sessionguard.Guard
	notifications notificationSink
	agentEvents   ports.AgentEvents
	turnRecorder  TurnRecorder
	// completionTerminator is late-bound because Session Manager itself depends
	// on this lifecycle reducer. It is required before the SCM observer starts.
	completionTerminator sessionTerminator
	// stopApp ends the app that a session keeps running to show its pull
	// request. Late-bound, as above; nil when nothing runs any.
	stopApp            func(context.Context, domain.SessionID)
	deferredWG         sync.WaitGroup
	deferredRetryDelay time.Duration
	teardownAdmitted   map[domain.SessionID]*domain.SessionControllerOwner
	desktopMerges      map[domain.SessionID]int
	// heldFeedback is the last observation of each PR whose comment-only
	// review waits for AO's review pass; the review sweep re-runs it from
	// stored state. Guarded by mu.
	heldFeedback map[string]heldObservation
	// archiveOnMerge reads the Archive on merge setting at each merge; nil is on.
	archiveOnMerge func(context.Context) bool
	reportsPrompts func(domain.AgentHarness) bool
	// reviewThreads is late-bound because the SCM observer itself depends on
	// this lifecycle reducer. Nil relays review feedback from the stored threads.
	reviewThreads reviewThreadReader
	// usageFinalizer is late-bound because the usage pipeline is optional. It
	// receives terminal intent before is_terminated makes the session ineligible
	// for normal source discovery.
	usageFinalizer   sessionUsageFinalizer
	usageReactivator sessionUsageReactivator
	containers       ports.ContainerReaper
	projects         projectConfigLoader
	operationGateMu  sync.RWMutex
	operationGate    sessionOperationGate
	// dataDir backs ReconcileSessionOutputType's artifact-dir fallback for
	// sessions rows created before session_output_type/artifact_dir existed.
	dataDir string

	// batch is the PR feedback each session still owes its agent (batch.go).
	batch batchState

	mu        sync.Mutex
	window    time.Duration
	clock     func() time.Time
	react     reactionState
	telemetry ports.EventSink
	delivery  *deliverytelemetry.Recorder
	// fb holds the SCM feedback latency facts (see feedback_telemetry.go).
	fb      feedbackTelemetry
	ciSteer ciSteerState
	// flights tracks, per session, the in-flight tool executions and the
	// pending permission dialog's identity (see toolFlight). Guarded by mu.
	flights map[domain.SessionID]*toolFlight
	// steps is each session's recent tool calls for the memory window, from
	// tool-use hooks (see steps.go). Guarded by mu.
	steps map[domain.SessionID][]domain.SessionStep
	// pendingLaunches closes the small ordering gap between starting a supervised
	// process and durably recording its generation in MarkSpawned. A hook from
	// that exact generation waits on ready instead of being discarded as stale.
	// This coordination is intentionally memory-only: a daemon crash leaves the
	// durable session exited, so the user can safely retry the resume.
	pendingLaunches map[domain.SessionID]pendingLaunch
	// kimiChildren counts each Kimi session's open child agents (see
	// kimiChildSignalLocked). Guarded by mu.
	kimiChildren map[domain.SessionID]kimiChildState
	// steerActive reports whether a harness can safely receive a write during an
	// active turn (input steers the run) rather than only while idle. Supplied by
	// the agent adapter via WithActiveSteering; the default answers false, so an
	// unknown harness is only written to while idle.
	steerActive             func(domain.AgentHarness) bool
	startupSignalGatesInput func(domain.AgentHarness) bool
	// urgentNudgeWaitingInputSafe reports whether a harness surfaces a permission
	// dialog AS blocked (rather than as waiting_input), so an urgent merge-conflict
	// nudge is safe to paste at a waiting_input prompt. Supplied by the agent
	// adapter via WithUrgentNudgeGate; the default answers false, so an unknown
	// harness never takes an urgent write while waiting_input.
	urgentNudgeWaitingInputSafe func(domain.AgentHarness) bool
	// reviewNoticeMu serializes "review done" deliveries so the submit path,
	// a PR observation, and the sweep can never send the same notice twice.
	reviewNoticeMu sync.Mutex
}

// New builds a Lifecycle Manager over the session store it writes and the messenger it uses for agent nudges.
func New(store sessionStore, messenger ports.AgentMessenger, opts ...Option) *Manager {
	// UTC so activity-driven LastActivityAt/UpdatedAt match spawn-stamped
	// timestamps (the session manager clock is UTC too); a local clock here left
	// `ao session get` showing created in UTC but updated in local time. A
	// WithClock option may still override this in tests.
	clock := func() time.Time { return time.Now().UTC() }
	m := &Manager{
		store:                       store,
		window:                      defaultRecentActivityWindow,
		clock:                       clock,
		react:                       newReactionState(),
		flights:                     map[domain.SessionID]*toolFlight{},
		steps:                       map[domain.SessionID][]domain.SessionStep{},
		pendingLaunches:             map[domain.SessionID]pendingLaunch{},
		kimiChildren:                map[domain.SessionID]kimiChildState{},
		steerActive:                 func(domain.AgentHarness) bool { return false },
		startupSignalGatesInput:     func(domain.AgentHarness) bool { return false },
		urgentNudgeWaitingInputSafe: func(domain.AgentHarness) bool { return false },
	}
	if messenger != nil {
		m.guard = sessionguard.New(store, messenger, nil)
	}
	for _, opt := range opts {
		opt(m)
	}
	if m.guard != nil {
		m.guard.SetStartupSignalGate(m.startupSignalGatesInput)
	}
	return m
}

// SetAppStopper wires how the app that a session keeps running for its pull
// request is stopped, once no pull request of the session is open or the
// session ends.
func (m *Manager) SetAppStopper(stop func(context.Context, domain.SessionID)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopApp = stop
}

// endApp stops the session's app beside the caller: its stop command can take
// a minute.
func (m *Manager) endApp(ctx context.Context, id domain.SessionID) {
	m.mu.Lock()
	stop := m.stopApp
	m.mu.Unlock()
	if stop == nil {
		return
	}
	m.deferredWG.Go(func() { stop(context.WithoutCancel(ctx), id) })
}

// endAppWithoutOpenPR stops the session's app when its last open pull request
// was merged or closed.
func (m *Manager) endAppWithoutOpenPR(ctx context.Context, id domain.SessionID) {
	prs, err := m.store.ListPRsBySession(ctx, id)
	if err != nil {
		slog.Default().Warn("lifecycle: list pull requests to stop a session's app", "session", id, "err", err)
		return
	}
	if !slices.ContainsFunc(prs, func(pr domain.PullRequest) bool { return !pr.Merged && !pr.Closed }) {
		m.endApp(ctx, id)
	}
}

// SetCompletionTerminator wires merge completion to the same teardown path as
// an explicit user kill.
func (m *Manager) SetCompletionTerminator(terminator sessionTerminator) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.completionTerminator = terminator
}

// SetArchiveOnMergeEnabled wires the Archive on merge setting. When it reads
// off, a merge leaves the session open.
func (m *Manager) SetArchiveOnMergeEnabled(enabled func(context.Context) bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.archiveOnMerge = enabled
}

// SetReviewThreadReader wires the provider read that re-checks review threads
// right before review feedback is relayed.
func (m *Manager) SetReviewThreadReader(reader reviewThreadReader) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.reviewThreads = reader
}

// SetUsageFinalizer wires termination and relaunches to usage collection.
// Telemetry failures never block the lifecycle transition.
func (m *Manager) SetUsageFinalizer(finalizer sessionUsageFinalizer) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.usageFinalizer = finalizer
	m.usageReactivator, _ = finalizer.(sessionUsageReactivator)
}

// SetSessionOperationGate prevents observation-driven terminal facts from
// racing AO's deliberate provider replacement/relaunch operations.
func (m *Manager) SetSessionOperationGate(gate sessionOperationGate) {
	m.operationGateMu.Lock()
	m.operationGate = gate
	m.operationGateMu.Unlock()
}

func (m *Manager) sessionMutationInProgress(id domain.SessionID) bool {
	m.operationGateMu.RLock()
	gate := m.operationGate
	m.operationGateMu.RUnlock()
	return gate != nil && gate.SessionMutationInProgress(id)
}

// PrepareLaunch registers a supervised generation before the runtime starts.
// Hooks from that exact generation wait until MarkSpawned commits the generation
// instead of racing the old durable generation and being discarded as stale.
func (m *Manager) PrepareLaunch(id domain.SessionID, launchID string) error {
	launchID = strings.TrimSpace(launchID)
	if launchID == "" {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if pending, ok := m.pendingLaunches[id]; ok {
		if pending.launchID == launchID {
			return nil
		}
		return errors.Errorf("lifecycle: session %q already has launch %q in progress", id, pending.launchID)
	}
	m.pendingLaunches[id] = pendingLaunch{launchID: launchID, ready: make(chan struct{})}
	return nil
}

// CancelLaunch releases hooks waiting on a generation whose runtime failed to
// start. Once released, normal generation fencing discards those signals.
func (m *Manager) CancelLaunch(id domain.SessionID, launchID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.finishLaunchLocked(id, strings.TrimSpace(launchID))
}

// ReleaseLaunch publishes that the caller has durably committed the prepared
// generation. Hooks waiting behind PrepareLaunch may now re-read the session
// row and pass normal generation fencing. Unlike MarkSpawned, this does not
// rewrite session ownership.
func (m *Manager) ReleaseLaunch(id domain.SessionID, launchID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.finishLaunchLocked(id, strings.TrimSpace(launchID))
}

func (m *Manager) finishLaunchLocked(id domain.SessionID, launchID string) {
	if launchID == "" {
		return
	}
	pending, ok := m.pendingLaunches[id]
	if !ok || pending.launchID != launchID {
		return
	}
	delete(m.pendingLaunches, id)
	close(pending.ready)
}

func (m *Manager) mutate(ctx context.Context, id domain.SessionID, fn func(domain.SessionRecord, time.Time) (domain.SessionRecord, bool)) error {
	m.mu.Lock()
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil || !ok {
		m.mu.Unlock()
		return err
	}
	now := m.clock()
	next, changed := fn(rec, now)
	if !changed {
		m.mu.Unlock()
		return nil
	}
	next.UpdatedAt = now
	if err := m.store.UpdateSession(ctx, next); err != nil {
		m.mu.Unlock()
		return err
	}
	m.mu.Unlock()
	// Notification side effects run outside the reducer lock, like the activity
	// path does: a slow notification store must never stall lifecycle writes.
	m.resolveNotifications(ctx, staleSessionResolutions(rec, next, now)...)
	return nil
}

// staleSessionResolutions reports the notifications a session write just made
// stale: its needs-input one, and once it ends, its replies, which nobody is
// waiting to read any more.
func staleSessionResolutions(prev, next domain.SessionRecord, now time.Time) []ports.NotificationResolution {
	resolutions := needsInputResolutions(prev, next, now)
	if !prev.IsTerminated && next.IsTerminated {
		resolutions = append(resolutions, ports.NotificationResolution{
			Type:       domain.NotificationTurnFinished,
			SessionID:  next.ID,
			ResolvedAt: now,
		})
	}
	return resolutions
}

// needsInputResolutions reports the needs-input notification a session write
// just made stale. A session that stopped waiting on the user — because the
// input arrived, or because the session ended — has nothing left to resolve.
func needsInputResolutions(prev, next domain.SessionRecord, now time.Time) []ports.NotificationResolution {
	if !prev.Activity.State.NeedsInput() {
		return nil
	}
	if next.Activity.State.NeedsInput() && !next.IsTerminated {
		return nil
	}
	return []ports.NotificationResolution{{
		Type:       domain.NotificationNeedsInput,
		SessionID:  next.ID,
		ResolvedAt: now,
	}}
}

// ApplyRuntimeObservation only writes when runtime liveness is unambiguous. A
// failed probe or liveness disagreement is ignored. Runtime death keeps the
// existing recent-activity guard; supervised workload death is independently
// fenced by the launch generation and never terminates the runtime.
func (m *Manager) ApplyRuntimeObservation(ctx context.Context, id domain.SessionID, f ports.RuntimeFacts) error {
	matchesLaunch := func(cur domain.SessionRecord) bool {
		currentLaunch := cur.Metadata.RuntimeLaunchID
		return currentLaunch == "" || f.LaunchID == currentLaunch
	}
	var (
		finalizer             sessionUsageFinalizer
		terminationLaunch     string
		terminationRevision   int64
		shouldTerminate       bool
		exitedWithMergePolicy bool
		mergeOwner            domain.SessionControllerOwner
	)
	if err := m.mutate(ctx, id, func(cur domain.SessionRecord, now time.Time) (domain.SessionRecord, bool) {
		if cur.IsTerminated || !matchesLaunch(cur) {
			return cur, false
		}
		currentLaunch := cur.Metadata.RuntimeLaunchID
		if currentLaunch != "" && f.Runtime == ports.ProbeAlive && f.Workload == ports.ProbeDead {
			if cur.Activity.State == domain.ActivityExited {
				return cur, false
			}
			next := cur
			next.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: timeOr(f.ObservedAt, now)}
			delete(m.flights, id)
			mergeOwner = cur.ControllerOwner()
			exitedWithMergePolicy = canAutoArchiveOnPRMerge(cur) && m.completionTerminator != nil
			return next, true
		}
		// AO destroyed this launch's terminal on purpose and kept the session
		// (an agent exit); Resume builds a new one. Its death is not a crash.
		if cur.RuntimeReleased() {
			return cur, false
		}
		if !runtimeClearlyDead(f, cur.Activity, now, m.window) {
			return cur, false
		}
		if m.sessionMutationInProgress(id) {
			return cur, false
		}
		finalizer = m.usageFinalizer
		terminationLaunch = currentLaunch
		terminationRevision = cur.Revision
		shouldTerminate = true
		return cur, false
	}); err != nil {
		return err
	}
	if exitedWithMergePolicy {
		if done, err := m.sessionComplete(ctx, id); err != nil || done {
			m.scheduleDeferredMerge(ctx, id, mergeOwner)
		}
	}
	if !shouldTerminate {
		return nil
	}

	finalizeSessionUsage(ctx, id, terminationLaunch, terminationRevision, finalizer)

	terminated := false
	var beforeEnd domain.SessionRecord
	err := m.mutate(ctx, id, func(cur domain.SessionRecord, now time.Time) (domain.SessionRecord, bool) {
		if cur.IsTerminated || cur.Revision != terminationRevision ||
			cur.Metadata.RuntimeLaunchID != terminationLaunch || !matchesLaunch(cur) ||
			!runtimeClearlyDead(f, cur.Activity, now, m.window) || m.sessionMutationInProgress(id) {
			return cur, false
		}
		next := cur
		next.IsTerminated = true
		next.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: timeOr(f.ObservedAt, now)}
		// Reaper-driven death (crash/SIGKILL) never fires a session-end hook,
		// so this is the last chance to release the session's tool-flight
		// state; a leaked entry would otherwise persist for the daemon's life
		// (later observations return early on cur.IsTerminated). Runs under
		// m.mu — mutate holds it across this callback.
		delete(m.flights, id)
		delete(m.steps, id)
		delete(m.kimiChildren, id)
		terminated = true
		beforeEnd = cur
		return next, true
	})
	if err != nil {
		return err
	}
	if terminated {
		m.delivery.SessionEnded(ctx, beforeEnd, deliverytelemetry.EndRuntimeDied)
		if m.agentEvents != nil && beforeEnd.Activity.State != domain.ActivityExited {
			m.agentEvents.SessionDied(beforeEnd)
		}
		// Route reaper-observed death through the same container-reap hook as
		// every other terminal path (#2652): a crash/SIGKILL detected by the
		// runtime reaper must not leave the session's Docker containers behind
		// just because it never called MarkTerminated directly.
		m.reapSessionContainers(ctx, id)
	}
	return nil
}

// A concurrent session writer can advance updated_at between lifecycle's read
// and its guarded projection. Retry from the new durable record a bounded
// number of times so the signal is reduced against the facts that actually won
// instead of overwriting them with a stale full projection.
const maxActivitySignalProjectionRetries = 3

// nonInteractiveNativeEntrypoint reports whether a hook came from a headless
// Claude process. Claude forces CLAUDE_CODE_ENTRYPOINT to sdk-cli for -p runs,
// even when the parent interactive session exported "cli", while SDK hosts set
// sdk-ts/sdk-py. Other values, including unset, keep today's semantics.
func nonInteractiveNativeEntrypoint(entrypoint string) bool {
	switch strings.TrimSpace(entrypoint) {
	case "sdk-cli", "sdk-ts", "sdk-py":
		return true
	}
	return false
}

// ApplyActivitySignal records an authoritative agent activity signal and any
// native agent session id carried alongside it. Metadata-only hooks leave the
// existing activity and first-signal facts untouched.
func (m *Manager) ApplyActivitySignal(ctx context.Context, id domain.SessionID, s ports.ActivitySignal) error {
	// Any state change may free the agent for PR feedback it is owed: a
	// submitted prompt clears a terminal draft, a resumed agent takes what waited.
	defer m.KickFeedback(id)
	// Subagent answers, including prompt suggestions, are not root-conversation
	// facts. Their usage is collected independently from lifecycle metadata.
	s.SubagentID = strings.TrimSpace(s.SubagentID)
	// Kimi's subagent-stop names no child; kimiChildSignalLocked consumes it
	// after the launch fence.
	if s.Event == "subagent-stop" && s.SubagentID == "" && s.ExpectedHarness != domain.HarnessKimi {
		return nil
	}
	s.AgentSessionID = strings.TrimSpace(s.AgentSessionID)
	s.LatestUserPrompt = strings.TrimSpace(s.LatestUserPrompt)
	s.LatestAssistantUpdate = strings.TrimSpace(s.LatestAssistantUpdate)
	s.TranscriptPath = strings.TrimSpace(s.TranscriptPath)
	s.LaunchID = strings.TrimSpace(s.LaunchID)
	s.ControllerGeneration = strings.TrimSpace(s.ControllerGeneration)
	// A non-interactive provider process (e.g. a summarizer's `claude -p` run in
	// the session worktree) inherits AO_SESSION_ID and AO_RUNTIME_LAUNCH_ID, so
	// the launch-generation fence below cannot reject it. AO never launches such
	// a process as a hook-reporting session runtime, and Chat controllers report
	// through ControllerGeneration rather than hooks. Its identity, transcript,
	// and SessionEnd must not replace the live runtime's facts (#6454).
	if s.ControllerGeneration == "" && nonInteractiveNativeEntrypoint(s.NativeEntrypoint) {
		return nil
	}
	s.ProviderTurnID = strings.TrimSpace(s.ProviderTurnID)
	s.SubmissionID = strings.TrimSpace(s.SubmissionID)
	s.CoordinationID = strings.TrimSpace(s.CoordinationID)
	if s.SubagentID != "" {
		// Child hook identity and transcript are not the root conversation's
		// resumable identity or history checkpoint.
		s.AgentSessionID = ""
		s.TranscriptPath = ""
		s.LatestUserPrompt = ""
		s.LatestAssistantUpdate = ""
		s.FinalAssistantMessage = ""
		s.TurnUserRequest = ""
		s.ProviderTurnID = ""
	}
	if !s.ConversationCheckpointOrigin.Valid() {
		s.ConversationCheckpointOrigin = domain.ConversationCheckpointOriginUnknown
	}
	var semanticDeliveryStore semanticDeliveryActivityStore
	semanticDeliverySignal := s.Event == "user-prompt-submit" && s.SubagentID == "" && s.CoordinationID != ""
	// The hook event is the provenance boundary for provider text. Native hook
	// payloads repeat similarly named aliases on tool, lifecycle, and subagent
	// events, so accepting a field merely because it is non-empty can promote an
	// unrelated message into a hard native-history checkpoint. Missing event
	// provenance is untrusted as well: these text fields and Event were introduced
	// together on AO's activity wire contract.
	switch s.Event {
	case "user-prompt-submit":
		s.LatestAssistantUpdate = ""
	case "stop":
		s.LatestUserPrompt = ""
	default:
		s.LatestUserPrompt = ""
		s.LatestAssistantUpdate = ""
		s.ProviderTurnID = ""
	}
	if !s.Valid && s.SubagentID == "" && s.AgentSessionID == "" && s.LatestUserPrompt == "" && s.LatestAssistantUpdate == "" && s.TranscriptPath == "" {
		return nil
	}
	m.mu.Lock()
	for {
		pending, ok := m.pendingLaunches[id]
		if !ok || s.LaunchID == "" || pending.launchID != s.LaunchID {
			break
		}
		ready := pending.ready
		m.mu.Unlock()
		select {
		case <-ready:
			m.mu.Lock()
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	projectionAttempts := 0
	terminalTurnRecorded := false
	originalSignal := s
retryProjection:
	var intent *ports.NotificationIntent
	s = originalSignal
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	if !ok {
		m.mu.Unlock()
		return errors.Errorf("%w: %s", ports.ErrSessionNotFound, id)
	}
	observedRevision := rec.Revision
	now := m.clock()
	if rec.IsTerminated {
		delete(m.flights, id)
		delete(m.steps, id)
		delete(m.kimiChildren, id)
		m.mu.Unlock()
		return nil
	}
	if s.ExpectedHarness != "" && s.ExpectedHarness != rec.Harness {
		m.mu.Unlock()
		return nil
	}
	if s.UnlessExited && rec.Activity.State == domain.ActivityExited {
		m.mu.Unlock()
		return nil
	}
	mode := domain.NormalizeSessionMode(rec.Mode)
	// Rollback restores the TUI mode before its replacement runtime has a launch
	// generation. While the durable transition remains active, an untagged hook
	// can only belong to the stopped source runtime and must not claim this brief
	// ownerless epoch. Once relaunch commits RuntimeLaunchID, the normal generation
	// fence below takes over.
	if mode == domain.SessionModeTUI && rec.Metadata.RuntimeLaunchID == "" && s.LaunchID == "" {
		if reader, ok := m.store.(interfaceTransitionReader); ok {
			_, active, transitionErr := reader.GetActiveSessionInterfaceTransition(ctx, id)
			if transitionErr != nil {
				m.mu.Unlock()
				return errors.Errorf("lifecycle: read active interface transition: %w", transitionErr)
			}
			if active {
				m.mu.Unlock()
				return nil
			}
		}
	}
	currentChatController := mode == domain.SessionModeChat &&
		s.ControllerGeneration != "" &&
		s.ControllerGeneration == rec.Metadata.ControllerGeneration
	// Controller ownership is mode-specific. A Chat controller has no terminal
	// launch id, so stale TUI metadata must not veto its current generation.
	// Provider hooks inherited from a shell never receive that internal
	// credential and therefore cannot mutate structured Chat lifecycle facts.
	// In TUI, a tagged callback must name the current launch; clearing that
	// launch during a handoff does not authorize the stopped source's callbacks.
	if mode != domain.SessionModeChat &&
		(s.LaunchID != "" || rec.Metadata.RuntimeLaunchID != "") &&
		s.LaunchID != rec.Metadata.RuntimeLaunchID {
		m.mu.Unlock()
		return nil
	}
	if (mode == domain.SessionModeChat && !currentChatController) ||
		(mode != domain.SessionModeChat && s.ControllerGeneration != "") {
		m.mu.Unlock()
		return nil
	}
	// Acceptance is scoped to a runtime launch. Without one, or without a store
	// that records it, the projection below still applies; SendSemantic refuses
	// sessions that have no launch, so nothing waits on that acceptance.
	if semanticDeliverySignal && mode != domain.SessionModeChat && s.LaunchID != "" {
		semanticDeliveryStore, _ = m.store.(semanticDeliveryActivityStore)
	}
	if s.ExpectedRevision != nil && rec.Revision != *s.ExpectedRevision {
		m.mu.Unlock()
		return nil
	}
	// Conversation text is meaningful only inside one provider identity, owner
	// generation, and main turn. Reduce it as one durable state machine so a Stop
	// whose UserPromptSubmit was lost can never borrow the prior turn's prompt.
	checkpoint := rec.Metadata
	completedCheckpoint := false
	previousNativeID := rec.Metadata.AgentSessionID
	if previousNativeID == "" {
		previousNativeID = rec.Metadata.ProviderConversationID
	}
	// Claude Code stopped before its --resume loads reports SessionEnd under a
	// fresh id it never wrote a transcript for; the resumed conversation stays.
	if rec.Harness == domain.HarnessClaudeCode && s.Event == "session-end" && previousNativeID != "" && s.AgentSessionID != previousNativeID {
		s.AgentSessionID, s.TranscriptPath = "", ""
	}
	nativeIdentityChanged := s.AgentSessionID != "" && previousNativeID != "" && s.AgentSessionID != previousNativeID
	if nativeIdentityChanged && !s.Timestamp.IsZero() &&
		!rec.Metadata.NativeIdentityObservedAt.IsZero() && !s.Timestamp.After(rec.Metadata.NativeIdentityObservedAt) {
		m.mu.Unlock()
		return nil
	}
	kimiBeforeProjection, kimiTracked := m.kimiChildren[id]
	kimiChild := m.kimiChildSignalLocked(rec, s, now)
	if kimiChild.consumed {
		m.mu.Unlock()
		return nil
	}
	// Every ownership fence, the native thread's included, has accepted the
	// signal. A revision retry reduces the same signal again, so the turn is
	// recorded once.
	if !terminalTurnRecorded && mode == domain.SessionModeTUI {
		terminalTurnRecorded = true
		m.recordTerminalTurn(ctx, rec, s, now)
		if kimiChild.endsFailedTurn {
			m.closeFailedTerminalTurn(ctx, rec, s, now)
		}
	}
	resetConversationCheckpoint :=
		nativeIdentityChanged ||
			(s.AgentSessionID != "" && s.LaunchID != "" &&
				s.LaunchID != rec.Metadata.AgentSessionIDLaunchID) ||
			(s.Event == "session-start" && s.LaunchID != "" &&
				s.LaunchID != rec.Metadata.AgentSessionIDLaunchID)
	if resetConversationCheckpoint {
		checkpoint.LatestUserPrompt = ""
		checkpoint.LatestAssistantUpdate = ""
		checkpoint.LatestAssistantUpdateAt = time.Time{}
		checkpoint.ConversationCheckpointState = domain.ConversationCheckpointEmpty
		checkpoint.ConversationCheckpointGeneration = ""
		checkpoint.ConversationCheckpointNativeID = ""
		checkpoint.ConversationCheckpointTurnID = ""
		if nativeIdentityChanged {
			checkpoint.NativeTranscriptPath = ""
			checkpoint.ConversationCheckpointUnsettled = false
			checkpoint.NativeCheckpointEvidence = ""
		}
	}
	ownerGeneration := ""
	switch mode {
	case domain.SessionModeTUI:
		if s.LaunchID != "" {
			ownerGeneration = s.LaunchID
		}
	case domain.SessionModeChat:
		if s.ControllerGeneration != "" {
			ownerGeneration = s.ControllerGeneration
		}
	}
	checkpointNativeID := s.AgentSessionID
	if checkpointNativeID == "" && ownerGeneration != "" &&
		rec.Metadata.AgentSessionIDLaunchID == ownerGeneration {
		checkpointNativeID = rec.Metadata.AgentSessionID
	}
	claudeNativeBoundary := rec.Harness == domain.HarnessClaudeCode && mode == domain.SessionModeTUI &&
		ownerGeneration != "" && checkpointNativeID != "" && (s.Event == "user-prompt-submit" || s.Event == "stop")
	if claudeNativeBoundary {
		if checkpoint.NativeCheckpointEvidence == "" && !nativeIdentityChanged &&
			(rec.Metadata.ConversationCheckpointState.Trusted() || rec.Metadata.ConversationCheckpointUnsettled) {
			// A pre-upgrade pending/ambiguous boundary has no retained native witness.
			// Starting a new evidence journal must not silently discharge that debt.
			checkpoint.NativeCheckpointEvidence = `{"invalid":true}`
		}
		text := s.LatestAssistantUpdate
		if s.Event == "user-prompt-submit" {
			text = s.LatestUserPrompt
		}
		checkpoint.NativeCheckpointEvidence = domain.AppendNativeCheckpoint(
			checkpoint.NativeCheckpointEvidence, checkpointNativeID, domain.NativeCheckpointObservation{
				Generation: ownerGeneration, PromptID: s.ProviderTurnID, Submission: s.Event == "user-prompt-submit", SubmissionID: s.SubmissionID,
				Text: text, Coordination: s.ConversationCheckpointOrigin == domain.ConversationCheckpointOriginCoordination,
			})
	}
	switch s.Event {
	case "user-prompt-submit":
		if s.ConversationCheckpointOrigin == domain.ConversationCheckpointOriginCoordination {
			// Preserve the last real human facts and their timestamp, but durably
			// mark this owner turn as coordination so a promptless Stop cannot
			// promote its response. Chat still checks the preceding human text.
			checkpoint.ConversationCheckpointState = domain.ConversationCheckpointCoordination
			checkpoint.ConversationCheckpointGeneration = ownerGeneration
			checkpoint.ConversationCheckpointNativeID = checkpointNativeID
			checkpoint.ConversationCheckpointTurnID = s.CoordinationID
		} else {
			promptAt := timeOr(s.Timestamp, now)
			sameCheckpointOwner := !resetConversationCheckpoint && ownerGeneration != "" &&
				checkpoint.ConversationCheckpointGeneration == ownerGeneration &&
				checkpoint.ConversationCheckpointNativeID == checkpointNativeID
			if sameCheckpointOwner && (promptAt.Before(checkpoint.LatestUserPromptAt) ||
				(promptAt.Equal(checkpoint.LatestUserPromptAt) && s.LatestUserPrompt == checkpoint.LatestUserPrompt)) {
				// A delayed/duplicate prompt must not replace a newer coherent
				// checkpoint or clear its answer. Equal-time different text still
				// establishes a new boundary; timestamps alone cannot order it.
				if s.LatestUserPrompt != checkpoint.LatestUserPrompt {
					// The timestamp may be a prior owner's high-water mark after
					// clock skew. Do not let this prompt's Stop validate old text.
					checkpoint.ConversationCheckpointUnsettled = true
				}
				break
			}
			checkpoint.LatestUserPrompt = s.LatestUserPrompt
			if promptAt.After(checkpoint.LatestUserPromptAt) {
				// Owner changes can carry skewed clocks. Preserve the last-human
				// high-water time while replacing all checkpoint text/provenance.
				checkpoint.LatestUserPromptAt = promptAt
			}
			checkpoint.LatestAssistantUpdate = ""
			checkpoint.LatestAssistantUpdateAt = time.Time{}
			checkpoint.ConversationCheckpointUnsettled = false
			checkpoint.ConversationCheckpointGeneration = ""
			checkpoint.ConversationCheckpointNativeID = ""
			checkpoint.ConversationCheckpointTurnID = ""
			if ownerGeneration != "" && checkpointNativeID != "" {
				checkpoint.ConversationCheckpointState = domain.ConversationCheckpointPrompt
				checkpoint.ConversationCheckpointGeneration = ownerGeneration
				checkpoint.ConversationCheckpointNativeID = checkpointNativeID
				if rec.Harness == domain.HarnessCodex {
					checkpoint.ConversationCheckpointTurnID = s.ProviderTurnID
				}
			} else {
				// An unowned event is retained conservatively for an ordinary strict
				// switch, but explicit provider-history recovery may identify it as
				// untrusted. It must not be upgraded by a later Stop.
				checkpoint.ConversationCheckpointState = domain.ConversationCheckpointLegacy
			}
		}
	case "stop":
		if claudeNativeBoundary {
			// A queued UserPromptSubmit reuses the executing prompt_id. Never certify
			// its text with this Stop's answer; native ancestry resolves the pair at
			// handoff, once the source is conclusively stopped.
			checkpoint.ConversationCheckpointUnsettled = true
			s.LatestAssistantUpdate = ""
			break
		}
		coordinationStop := s.ConversationCheckpointOrigin == domain.ConversationCheckpointOriginCoordination ||
			(checkpoint.ConversationCheckpointState == domain.ConversationCheckpointCoordination &&
				ownerGeneration != "" && checkpointNativeID != "" &&
				checkpoint.ConversationCheckpointGeneration == ownerGeneration &&
				checkpoint.ConversationCheckpointNativeID == checkpointNativeID)
		if coordinationStop {
			s.LatestAssistantUpdate = ""
			checkpoint.ConversationCheckpointState = domain.ConversationCheckpointCoordination
			checkpoint.ConversationCheckpointGeneration = ownerGeneration
			checkpoint.ConversationCheckpointNativeID = checkpointNativeID
			if s.CoordinationID != "" {
				checkpoint.ConversationCheckpointTurnID = s.CoordinationID
			}
		} else if checkpoint.ConversationCheckpointState == domain.ConversationCheckpointPrompt &&
			!checkpoint.ConversationCheckpointUnsettled &&
			(s.Timestamp.IsZero() || !s.Timestamp.Before(checkpoint.LatestUserPromptAt)) &&
			ownerGeneration != "" && checkpointNativeID != "" &&
			checkpoint.ConversationCheckpointGeneration == ownerGeneration &&
			checkpoint.ConversationCheckpointNativeID == checkpointNativeID &&
			(checkpoint.ConversationCheckpointTurnID == "" || checkpoint.ConversationCheckpointTurnID == s.ProviderTurnID) {
			checkpoint.LatestAssistantUpdate = s.LatestAssistantUpdate
			checkpoint.LatestAssistantUpdateAt = timeOr(s.Timestamp, now)
			checkpoint.ConversationCheckpointState = domain.ConversationCheckpointComplete
			completedCheckpoint = true
		} else if ownerGeneration != "" && checkpointNativeID != "" {
			if rec.Harness == domain.HarnessAgy && mode == domain.SessionModeTUI {
				// Antigravity's documented PreInvocation and Stop hooks carry the
				// conversation id but no user prompt or turn identity. Its Stop
				// cannot prove a new AO checkpoint boundary, so retain the previous
				// coherent checkpoint and let Agy's native ACP history replay prove
				// the complete conversation at handoff. Marking this as an unresolved
				// boundary would permanently reject every TUI-to-Chat resume.
				s.LatestAssistantUpdate = ""
				break
			}
			// A scoped Stop without its prompt boundary proves some completed turn
			// exists, but neither text nor arrival order can identify it safely in a
			// provider replay: repeated answers collide, and a delayed prior Stop may
			// arrive after a pane-delivered prompt. Preserve the existing checkpoint
			// and retain a hard unresolved-boundary witness instead. A later canonical
			// prompt supersedes it; until then Chat replay must fail closed.
			checkpoint.ConversationCheckpointUnsettled = true
			s.LatestAssistantUpdate = ""
		} else if checkpoint.LatestUserPrompt == "" && s.LatestAssistantUpdate != "" {
			// An unowned standalone Stop can still be useful display/recovery context,
			// but it has no owner boundary that would make it a trusted history gate.
			// Retain it as legacy text without ever borrowing an earlier user prompt.
			checkpoint.LatestAssistantUpdate = s.LatestAssistantUpdate
			checkpoint.LatestAssistantUpdateAt = timeOr(s.Timestamp, now)
			checkpoint.ConversationCheckpointState = domain.ConversationCheckpointLegacy
			checkpoint.ConversationCheckpointGeneration = ""
			checkpoint.ConversationCheckpointNativeID = ""
			checkpoint.ConversationCheckpointTurnID = ""
		} else {
			// No matching pending prompt means this Stop is duplicate, delayed, or
			// missing its turn boundary. Preserve the prior coherent checkpoint.
			s.LatestAssistantUpdate = ""
		}
	}
	// An explicit prompt submission or authoritative liveness probe is proof
	// that an agent remains alive. Other same-generation
	// callbacks may have been delayed behind the process-exit report and cannot
	// resurrect an exited workload.
	if rec.Activity.State == domain.ActivityExited && (s.Valid || s.SubagentID != "") && s.State != domain.ActivityExited &&
		(s.State != domain.ActivityActive || s.Event != "user-prompt-submit") && !currentChatController &&
		s.Event != "liveness-probe" {
		m.mu.Unlock()
		return nil
	}
	s, subagentFacts, parentEnd, err := reduceSubagentActivity(rec, s, now)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	storedSubagentFacts := ""
	switch rec.Harness {
	case domain.HarnessClaudeCode:
		storedSubagentFacts = rec.Metadata.ClaudeActivityFacts
		checkpoint.ClaudeActivityFacts = subagentFacts
	case domain.HarnessCodex:
		storedSubagentFacts = rec.Metadata.CodexActivityFacts
		checkpoint.CodexActivityFacts = subagentFacts
	}
	// Event-tagged signals fold through the session's tool-flight state first:
	// they may be suppressed (state write skipped) by the blocked-precedence
	// rule, while their tracking side effects still land. Untagged signals
	// (old CLIs, adapters without tool identity) retain their activity semantics,
	// but only event-tagged main-turn facts may advance checkpoint text or time.
	checkpointChanged := checkpoint.LatestUserPrompt != rec.Metadata.LatestUserPrompt ||
		!checkpoint.LatestAssistantUpdateAt.Equal(rec.Metadata.LatestAssistantUpdateAt) ||
		!checkpoint.LatestUserPromptAt.Equal(rec.Metadata.LatestUserPromptAt) ||
		checkpoint.LatestAssistantUpdate != rec.Metadata.LatestAssistantUpdate ||
		checkpoint.ConversationCheckpointState != rec.Metadata.ConversationCheckpointState ||
		checkpoint.ConversationCheckpointGeneration != rec.Metadata.ConversationCheckpointGeneration ||
		checkpoint.ConversationCheckpointNativeID != rec.Metadata.ConversationCheckpointNativeID ||
		checkpoint.ConversationCheckpointTurnID != rec.Metadata.ConversationCheckpointTurnID ||
		checkpoint.NativeCheckpointEvidence != rec.Metadata.NativeCheckpointEvidence ||
		checkpoint.ConversationCheckpointUnsettled != rec.Metadata.ConversationCheckpointUnsettled
	metadataChanged := (s.AgentSessionID != "" && rec.Metadata.AgentSessionID != s.AgentSessionID) ||
		(s.AgentSessionID != "" && s.Timestamp.After(rec.Metadata.NativeIdentityObservedAt)) ||
		(s.AgentSessionID != "" && rec.Metadata.AgentSessionIDLaunchID != s.LaunchID) ||
		(s.TranscriptPath != "" && rec.Metadata.NativeTranscriptPath != s.TranscriptPath) ||
		checkpointChanged || subagentFacts != storedSubagentFacts
	toolFlightBeforeProjection := cloneToolFlight(m.flights[id])
	nativeSessionChanged := s.AgentSessionID != "" &&
		(rec.Metadata.AgentSessionID != s.AgentSessionID || rec.Metadata.AgentSessionIDLaunchID != s.LaunchID)
	var usageReactivator sessionUsageReactivator
	if nativeSessionChanged {
		usageReactivator = m.usageReactivator
	}
	// Hooks post from their own processes and are stamped when they fire, so one
	// can reach AO after a later one: a delivered prompt's user-prompt-submit
	// landing after the Stop that ended its turn left the session active for
	// good (#6686). Once a signal has made the session idle, one that fired
	// before that idle keeps its metadata but cannot change the state. The
	// spawn's seeded idle is not a signal, so an early first hook still lands,
	// and an exited session stays resumable.
	lateSignal := false
	if s.Valid && s.State != domain.ActivityExited && !s.Timestamp.IsZero() &&
		rec.Activity.State == domain.ActivityIdle && !rec.FirstSignalAt.IsZero() &&
		s.Timestamp.Before(rec.Activity.LastActivityAt) {
		s.Valid, lateSignal = false, true
	}
	if s.Valid {
		s = m.applyToolPrecedenceLocked(id, rec.Harness, rec.Activity.State, s)
	}
	// A late prompt was still submitted: its metadata-only projection is what
	// records its delivery as accepted, so it is not skipped.
	if !s.Valid && !metadataChanged && (!lateSignal || semanticDeliveryStore == nil) {
		// The state write was suppressed (a tool event while a dialog is open, or
		// while the session is waiting on the user), but the tool really ran: the
		// step ring must still see the event, or a step opened by a pre would
		// never be closed by its post. No store write follows, so there is no
		// projection to restore against.
		if isToolUseEvent(s.Event) && (!lateSignal || isPostToolUseEvent(s.Event)) {
			m.recordStepLocked(id, s, now)
		}
		m.mu.Unlock()
		return nil
	}
	// Every fence has accepted the signal, so its tool step may land. A
	// projection that loses its revision race puts the steps back below, and
	// the retry records the step again against the fresh row.
	stepsBeforeProjection := m.stepsSnapshotLocked(id)
	// A late post still closes its step: the tool finished. A late pre opens none.
	if !lateSignal || isPostToolUseEvent(s.Event) {
		m.recordStepLocked(id, s, now)
	}
	project := func(next domain.SessionRecord) (applied, retry bool, err error) {
		if semanticDeliveryStore != nil {
			applied, err = semanticDeliveryStore.UpdateSessionFromActivitySignalAndAcceptSemanticDelivery(
				ctx, next, observedRevision, s.CoordinationID,
			)
		} else {
			applied, err = m.store.UpdateSessionFromActivitySignal(ctx, next, observedRevision)
		}
		if applied {
			if parentEnd.held != "" {
				ended := next
				ended.Activity.LastActivityAt = parentEnd.heldAt
				m.reportTurnEndAndReply(ctx, ended, parentEnd.held, false)
			}
			if lateSignal && parentEnd.event != "" {
				ended := next
				ended.Activity.LastActivityAt = timeOr(s.Timestamp, now)
				m.reportTurnEndAndReply(ctx, ended, parentEnd.event, false)
			}
			return applied, false, err
		}
		m.restoreToolFlightLocked(id, toolFlightBeforeProjection)
		m.restoreStepsLocked(id, stepsBeforeProjection)
		if kimiTracked {
			m.kimiChildren[id] = kimiBeforeProjection
		} else {
			delete(m.kimiChildren, id)
		}
		if err != nil {
			return false, false, err
		}
		// Only revision misses may retry; unchanged ownership fences still reject
		// the signal. Restore tool correlation before reducing the same signal again.
		current, found, err := m.store.GetSession(ctx, id)
		if err != nil || !found || current.Revision == observedRevision {
			return false, false, err
		}
		if projectionAttempts >= maxActivitySignalProjectionRetries {
			slog.Default().Warn("lifecycle: activity projection contention", "session", id, "event", s.Event, "attempts", projectionAttempts+1)
			return false, false, errors.Errorf("%w for %s: concurrent session writes exhausted %d attempts", ports.ErrActivityProjectionContention, id, projectionAttempts+1)
		}
		projectionAttempts++
		return false, true, nil
	}
	preserveUpdatedAt := s.PreserveUpdatedAt || isNonActivityStartOrProbe(s, false)
	if !s.Valid {
		rec.Metadata = checkpoint
		applyActivityMetadata(&rec.Metadata, s)
		if !preserveUpdatedAt || rec.UpdatedAt.IsZero() {
			rec.UpdatedAt = now
		}
		_, retry, err := project(rec)
		if err != nil {
			m.mu.Unlock()
			return err
		}
		if retry {
			goto retryProjection
		}
		m.mu.Unlock()
		if nativeSessionChanged {
			reactivateSessionUsage(ctx, id, rec.Metadata.RuntimeLaunchID, usageReactivator)
		}
		return nil
	}
	if metadataChanged {
		// Fold metadata into rec before copying it into next below, so the
		// activity and resume handle land in one store update.
		rec.Metadata = checkpoint
		applyActivityMetadata(&rec.Metadata, s)
	}
	prevState := rec.Activity.State
	prevAt := rec.Activity.LastActivityAt
	act := domain.Activity{State: s.State, LastActivityAt: timeOr(s.Timestamp, now)}
	sameState := sameActivity(rec.Activity, act)
	preserveUpdatedAt = s.PreserveUpdatedAt || isNonActivityStartOrProbe(s, sameState)
	// A same-state repeat is still a write when it is the FIRST signal for
	// this spawn: the receipt itself is a durable fact (it clears the
	// no_signal display status). Hook deliveries are best-effort, so the
	// first to ARRIVE may match the seeded state — e.g. a turn's "active"
	// POST is lost and its Stop hook lands idle on the idle-seeded row.
	// Some native CLIs only emit a post-agent boundary for tool-free turns.
	// A scoped, newer completion is fresh idle proof even when the durable
	// state stayed idle; otherwise terminal input permanently outlives it.
	// Keep ordinary same-state notifications and unowned callbacks deduplicated.
	// A Claude Stop is the same proof: recording a later turn end on an already
	// idle row is what lets the ordering fence above reject that turn's
	// late-arriving prompt.
	turnEnd := s.Event == "post-agent" || s.Event == "stop" || s.Event == "stop-failure"
	completedIdleTurn := s.State == domain.ActivityIdle && turnEnd &&
		s.LaunchID != "" && s.LaunchID == rec.Metadata.RuntimeLaunchID &&
		s.AgentSessionID != "" && s.AgentSessionID == rec.Metadata.AgentSessionID &&
		act.LastActivityAt.After(rec.Activity.LastActivityAt)
	if rec.Activity.State.NeedsInput() && s.State.NeedsInput() && s.ChatRequestID != "" && (rec.OwnerID != "" || rec.Kind == domain.KindSubagent) {
		intent = &ports.NotificationIntent{
			Type: domain.NotificationNeedsInput, SessionID: id, ProjectID: rec.ProjectID,
			SessionDisplayName: rec.DisplayName, CreatedAt: act.LastActivityAt, ChatRequestID: s.ChatRequestID, BotOnly: true,
		}
	}
	if sameState && !rec.FirstSignalAt.IsZero() && !completedIdleTurn {
		if metadataChanged || s.Event == "user-prompt-submit" {
			if !preserveUpdatedAt || rec.UpdatedAt.IsZero() {
				rec.UpdatedAt = now
			}
			applied, retry, err := project(rec)
			if err != nil {
				m.mu.Unlock()
				return err
			}
			if retry {
				goto retryProjection
			}
			if !applied {
				m.mu.Unlock()
				return nil
			}
		}
		m.mu.Unlock()
		if nativeSessionChanged {
			reactivateSessionUsage(ctx, id, rec.Metadata.RuntimeLaunchID, usageReactivator)
		}
		m.emitNotification(ctx, intent)
		return nil
	}
	next := rec
	next.Activity = act
	if next.FirstSignalAt.IsZero() {
		next.FirstSignalAt = timeOr(s.Timestamp, now)
	}
	if s.State == domain.ActivityExited {
		// The agent process can exit while its terminal remains
		// alive and inspectable. Do not infer session termination from this
		// hook; a runtime observation or explicit lifecycle action owns that
		// fact. No tool/permission correlation survives an agent process exit.
		delete(m.flights, id)
	}
	if !preserveUpdatedAt || next.UpdatedAt.IsZero() {
		next.UpdatedAt = now
	}
	applied, retry, err := project(next)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	if retry {
		goto retryProjection
	}
	if !applied {
		m.mu.Unlock()
		return nil
	}
	// Transition into the needs-input family (waiting_input or blocked) pings
	// the user; an in-family escalation (waiting_input -> blocked) does not
	// re-notify — the user was already pinged once for this pause.
	if !rec.Activity.State.NeedsInput() && next.Activity.State.NeedsInput() && !next.IsTerminated {
		intent = &ports.NotificationIntent{
			Type:               domain.NotificationNeedsInput,
			ChatRequestID:      s.ChatRequestID,
			SessionID:          next.ID,
			ProjectID:          next.ProjectID,
			CreatedAt:          next.Activity.LastActivityAt,
			SessionDisplayName: next.DisplayName,
		}
	}
	// Leaving the needs-input family is the user answering: the notification
	// that pinged them has nothing left to resolve.
	resolutions := staleSessionResolutions(rec, next, now)
	waitingEvents := m.waitingInputEvents(next, prevState, prevAt, now)
	died := (s.Event == "process-failed" || s.Event == "chat.controller.failed") && prevState != domain.ActivityExited &&
		next.Activity.State == domain.ActivityExited && m.agentEvents != nil && !m.sessionMutationInProgress(id)
	finishedIdle := prevState == domain.ActivityIdle && !prevAt.IsZero() &&
		next.Metadata.ConversationCheckpointState == domain.ConversationCheckpointComplete &&
		!next.Metadata.ConversationCheckpointUnsettled && next.Metadata.LatestAssistantUpdateAt.Equal(prevAt)
	finishedWaiting := next.Activity.State == domain.ActivityWaitingInput && (completedCheckpoint || finishedIdle)
	stopped := prevState != domain.ActivityIdle && prevState != domain.ActivityExited &&
		(next.Activity.State == domain.ActivityIdle || next.Activity.State == domain.ActivityExited)
	quiescedWithMergePolicy := (stopped || finishedWaiting) &&
		!next.IsTerminated && canAutoArchiveOnPRMerge(next) && m.completionTerminator != nil
	// Recorded under the lock, so turn starts and ends land in activity-commit order.
	if m.turnRecorder != nil && prevState != domain.ActivityActive && !prevState.NeedsInput() && next.Activity.State == domain.ActivityActive {
		m.turnRecorder.TurnStarted(next, now)
	}
	if m.turnRecorder != nil && prevState != domain.ActivityIdle && next.Activity.State == domain.ActivityIdle {
		m.turnRecorder.TurnEnded(next, now)
	}
	m.mu.Unlock()
	if nativeSessionChanged {
		reactivateSessionUsage(ctx, id, next.Metadata.RuntimeLaunchID, usageReactivator)
	}
	if prevState != domain.ActivityIdle && next.Activity.State == domain.ActivityIdle {
		m.operationGateMu.RLock()
		gate := m.operationGate
		m.operationGateMu.RUnlock()
		// A session manager that moves sessions to a new release hears of every
		// turn that ends. It must not block.
		if ender, ok := gate.(interface{ SessionTurnEnded(domain.SessionRecord) }); ok {
			ender.SessionTurnEnded(next)
		}
	}
	// An agent that stops mid-turn to ask the person something has a reply
	// waiting too; its turn end comes later.
	if prevState == domain.ActivityActive && next.Activity.State.NeedsInput() {
		m.recordReply(ctx, next.ID, next.Activity.LastActivityAt)
	}
	if next.Activity.State == domain.ActivityIdle && (prevState != domain.ActivityIdle || completedIdleTurn) {
		switch {
		case !parentEnd.reduced:
			m.reportTurnEndAndReply(ctx, next, s.Event, kimiChild.endsFailedTurn)
		case parentEnd.event != "":
			m.reportTurnEndAndReply(ctx, next, parentEnd.event, false)
		}
	}
	if died {
		m.agentEvents.SessionDied(next)
	}
	for _, ev := range waitingEvents {
		m.emitTelemetry(ctx, ev)
	}
	m.emitNotification(ctx, intent)
	m.resolveNotifications(ctx, resolutions...)
	if quiescedWithMergePolicy {
		if done, err := m.sessionComplete(ctx, id); err != nil || done {
			m.scheduleDeferredMerge(ctx, id, next.ControllerOwner())
		}
	}
	return nil
}

type replyRecorder interface {
	RecordSessionReply(ctx context.Context, id domain.SessionID, at time.Time) error
}

func (m *Manager) recordReply(ctx context.Context, id domain.SessionID, at time.Time) {
	recorder, ok := m.store.(replyRecorder)
	if !ok {
		return
	}
	// The activity write has committed; a canceled request must not drop its reply.
	if err := recorder.RecordSessionReply(context.WithoutCancel(ctx), id, at); err != nil {
		slog.Default().Warn("lifecycle: record reply failed", "session", id, "err", err)
	}
}

func (m *Manager) scheduleDeferredMerge(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner) {
	m.deferredWG.Add(1)
	go m.terminateDeferredMerge(context.WithoutCancel(ctx), id, owner)
}

func (m *Manager) admitDeferredMergeTeardown(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner) (admitted, retry bool, err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if ready, retry, err := m.mergeTeardownReady(ctx, id, owner); !ready {
		return false, retry, err
	}
	if m.teardownAdmitted == nil {
		m.teardownAdmitted = map[domain.SessionID]*domain.SessionControllerOwner{}
	}
	m.teardownAdmitted[id] = &owner
	return true, false, nil
}

// HoldMergeArchive covers the interval when the observer can see a merge before the provider replies.
func (m *Manager) HoldMergeArchive(id domain.SessionID) func() {
	m.mu.Lock()
	if m.desktopMerges == nil {
		m.desktopMerges = make(map[domain.SessionID]int)
	}
	m.desktopMerges[id]++
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.desktopMerges[id]--
		if m.desktopMerges[id] == 0 {
			delete(m.desktopMerges, id)
		}
	}
}

// mergeTeardownReady decides from stored facts alone; the caller holds m.mu.
func (m *Manager) mergeTeardownReady(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner) (ready, retry bool, err error) {
	if m.teardownAdmitted[id] != nil || m.desktopMerges[id] > 0 {
		return false, false, nil
	}
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return false, true, err
	}
	if !ok || rec.ControllerOwner() != owner || rec.IsTerminated || !canAutoArchiveOnPRMerge(rec) {
		return false, false, nil
	}
	if rec.IsPinned || rec.MidTurnForMergeArchive() {
		return false, false, nil
	}
	if m.archiveOnMerge != nil && !m.archiveOnMerge(ctx) {
		return false, false, nil
	}
	if m.sessionMutationInProgress(id) {
		return false, true, nil
	}
	return m.mergePRAndUsageEligible(ctx, rec)
}

func (m *Manager) mergePRAndUsageEligible(ctx context.Context, rec domain.SessionRecord) (eligible, retry bool, err error) {
	done, err := m.sessionComplete(ctx, rec.ID)
	if err != nil || !done {
		return false, err != nil, err
	}
	if held, err := m.awaitingOwnerWatch(ctx, rec.ID); err != nil || held {
		return false, true, err
	}
	inUse, err := m.inUseSinceMerge(ctx, rec)
	return err == nil && !inUse, err != nil, err
}

func (m *Manager) mergeArchiveAllowed(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	m.mu.Lock()
	held := m.desktopMerges[rec.ID] > 0
	enabled := m.archiveOnMerge
	m.mu.Unlock()
	if held || rec.IsTerminated || !canAutoArchiveOnPRMerge(rec) || rec.IsPinned || rec.MidTurnForMergeArchive() {
		return false, nil
	}
	if enabled != nil && !enabled(ctx) {
		return false, nil
	}
	eligible, _, err := m.mergePRAndUsageEligible(ctx, rec)
	return eligible, err
}

const abandonedAfter = 7 * 24 * time.Hour

func (m *Manager) inUseSinceMerge(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	used := rec.Metadata.LatestUserPromptAt
	if rec.Metadata.EngagedAt.After(used) {
		used = rec.Metadata.EngagedAt
	}
	if used.IsZero() {
		return false, nil
	}
	// Not judged by activity time, which waking a session moves, nor when typed prompts go unreported.
	seesPrompts := domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat || (m.reportsPrompts != nil && m.reportsPrompts(rec.Harness))
	cutoff := m.clock().Add(-abandonedAfter)
	if seesPrompts && used.Before(cutoff) && rec.Metadata.LatestInteractionAt.Before(cutoff) {
		return false, nil
	}
	prs, err := m.store.ListPRsBySession(ctx, rec.ID)
	if err != nil {
		return false, err
	}
	for _, pr := range prs {
		if !pr.Merged {
			continue
		}
		if pr.StateChangedAt.IsZero() || (!used.After(pr.StateChangedAt) && !rec.Metadata.EngagedAt.Equal(pr.StateChangedAt)) {
			return false, nil
		}
	}
	return true, nil
}

func (m *Manager) archiveMerged(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner) (retry bool, err error) {
	m.mu.Lock()
	terminator := m.completionTerminator
	ready, retry, err := m.mergeTeardownReady(ctx, id, owner)
	m.mu.Unlock()
	if !ready {
		return retry, err
	}
	if terminator != nil && terminator.HoldsArchive(ctx, id) {
		return true, nil
	}
	if admitted, retry, err := m.admitDeferredMergeTeardown(ctx, id, owner); !admitted {
		return retry, err
	}
	defer func() {
		m.mu.Lock()
		if admitted := m.teardownAdmitted[id]; admitted != nil && *admitted == owner {
			delete(m.teardownAdmitted, id)
		}
		m.mu.Unlock()
	}()
	return false, m.terminateCompletedSession(ctx, id, owner)
}

func (m *Manager) terminateDeferredMerge(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner) {
	defer m.deferredWG.Done()
	checkCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	retry, err := m.archiveMerged(checkCtx, id, owner)
	if retry {
		delay := m.deferredRetryDelay
		if delay <= 0 {
			delay = time.Second
		}
		timer := time.NewTimer(delay)
		select {
		case <-checkCtx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		_, err = m.archiveMerged(checkCtx, id, owner)
	}
	if err != nil {
		slog.Default().Warn("lifecycle: deferred merge teardown failed", "session", id, "err", err)
	}
}

// toolFlight tracks one session's in-flight tool executions and the pending
// permission dialog's identity, so a sticky `blocked` is cleared by the post
// of the exact approved tool — and by nothing else tool-shaped. Answering a
// permission dialog fires no hook of its own, so the approved tool's
// post-tool-use is the earliest observable "the decision was resolved"
// signal; but tool hooks also fire for parallel subagents on the same
// session, whose traffic must never clear a dialog that is still on screen.
// In-memory only: a daemon restart loses correlation evidence. Provider-specific
// compatibility paths and the limits of Kimi's bounded cache are documented below.
type toolFlight struct {
	// inflight maps toolUseID -> toolName for pre-tool-use signals whose post
	// has not arrived yet.
	inflight map[string]string
	// blockedCandidates holds the tool-use id of EVERY in-flight tool currently
	// holding an open dialog. Several dialogs can be open at once (a batch of
	// bash calls, for example), and each ask adds its own id: tracking only the
	// latest would let that tool's post release the block while an older dialog
	// is still on screen, and keystrokes meant for the agent would then type
	// into it. The block lifts when the last tracked tool's post arrives, at a
	// turn boundary, or on a permission resolution. Nil means nothing
	// tool-shaped may clear the block.
	blockedCandidates map[string]struct{}
	// An uncorrelated OpenCode ask remains pending until an explicit boundary.
	blockedUnknown bool
	// cursorPending counts native Cursor permission dialogs by execution family
	// and bounded tool name. Cursor does not provide tool-use ids, so a matching
	// after-execution event can clear only its own key, and the session remains
	// blocked until every observed dialog has completed.
	cursorPending map[string]int
	// kimiApprovals retains pending (false) and completed (true) native approval
	// identities. Completion must survive an empty pending set and turn boundaries
	// because Kimi's independent hook processes may deliver a result first.
	// kimiApprovalOrder is FIFO by first observation; duplicates never refresh it.
	// See kimi_approvals.go for the bound, overflow and cleanup contract.
	kimiApprovals        map[string]bool
	kimiApprovalOrder    []string
	kimiApprovalOverflow bool
}

func cloneToolFlight(flight *toolFlight) *toolFlight {
	if flight == nil {
		return nil
	}
	clone := &toolFlight{
		inflight:             make(map[string]string, len(flight.inflight)),
		cursorPending:        make(map[string]int, len(flight.cursorPending)),
		kimiApprovals:        make(map[string]bool, len(flight.kimiApprovals)),
		kimiApprovalOrder:    append([]string(nil), flight.kimiApprovalOrder...),
		kimiApprovalOverflow: flight.kimiApprovalOverflow,
		blockedUnknown:       flight.blockedUnknown,
	}
	for id, name := range flight.inflight {
		clone.inflight[id] = name
	}
	for id := range flight.blockedCandidates {
		if clone.blockedCandidates == nil {
			clone.blockedCandidates = make(map[string]struct{}, len(flight.blockedCandidates))
		}
		clone.blockedCandidates[id] = struct{}{}
	}
	for key, count := range flight.cursorPending {
		clone.cursorPending[key] = count
	}
	for id, completed := range flight.kimiApprovals {
		clone.kimiApprovals[id] = completed
	}
	return clone
}

// restoreToolFlightLocked rolls back the in-memory half of a reducer attempt
// whose durable session projection lost an optimistic revision race. The same
// signal will immediately be reduced again against the winning session row, so
// its tool correlation must also start from the same pre-attempt facts.
func (m *Manager) restoreToolFlightLocked(id domain.SessionID, snapshot *toolFlight) {
	if snapshot == nil {
		delete(m.flights, id)
		return
	}
	m.flights[id] = cloneToolFlight(snapshot)
}

// maxInflightTools caps a session's in-flight map so lost posts cannot grow
// it without bound; hitting the cap resets the map, degrading that session to
// turn-boundary clearing (fail-safe).
const maxInflightTools = 128

// isToolUseEvent reports whether the AO hook event is one of the tool-use
// trio whose signals must not demote a sticky state on their own.
func isToolUseEvent(event string) bool {
	return event == "pre-tool-use" || isPostToolUseEvent(event)
}

func isPostToolUseEvent(event string) bool {
	// post-tool-use-fail is retained for Kimchi hook files installed before the
	// adapter switched to AO's canonical failure event name.
	return event == "post-tool-use" || event == "post-tool-use-failure" || event == "post-tool-use-fail"
}

func cursorBeforeExecutionKey(s ports.ActivitySignal) (string, bool) {
	if s.ToolName == "" {
		return "", false
	}
	switch s.Event {
	case "before-shell-execution":
		return "shell\x00" + s.ToolName, true
	case "before-mcp-execution":
		return "mcp\x00" + s.ToolName, true
	default:
		return "", false
	}
}

func cursorResolvedExecutionKey(s ports.ActivitySignal) (string, bool) {
	if s.ToolName == "" {
		return "", false
	}
	switch s.Event {
	case "after-shell-execution", "cursor-shell-terminal-failure":
		return "shell\x00" + s.ToolName, true
	case "after-mcp-execution", "cursor-mcp-terminal-failure":
		return "mcp\x00" + s.ToolName, true
	default:
		return "", false
	}
}

// isTurnBoundaryEvent reports events that reliably mean the pending dialog is
// gone: a definitive permission reply, a new prompt, or the end of the turn or
// session. Generic active/tool events remain insufficient to clear blocked.
func isTurnBoundaryEvent(event string) bool {
	return event == "user-prompt-submit" || event == "stop" || event == "stop-failure" || event == "interrupt" || event == "session-end" ||
		event == "process-exited" || event == "process-failed" || event == "chat.controller.stopped" || event == "chat.controller.failed" ||
		event == "permission-resolved" ||
		event == "liveness-probe"
}

// isNonActivityStartOrProbe reports signals that only establish hook/provider
// liveness or native session identity without representing new user-visible
// work (SessionStart on resume, initial idle announcement on connect, or a
// liveness probe). An active -> idle chat.provider.idle still bumps UpdatedAt
// because it marks finished background work.
func isNonActivityStartOrProbe(s ports.ActivitySignal, sameState bool) bool {
	switch s.Event {
	case "session-start":
		return !s.Valid || s.State == domain.ActivityIdle
	case "liveness-probe":
		return s.State == domain.ActivityIdle
	case "chat.provider.idle":
		return sameState
	default:
		return false
	}
}

// applyToolPrecedenceLocked folds an event-tagged activity signal through the
// session's tool-flight state and decides whether its state write may
// proceed. Returned signal with Valid=false means "suppressed": the tracking
// side effects have landed but the state must not change. Signals without an
// Event pass through untouched — the compatibility contract for old CLIs and
// for adapters that don't tag their signals (their last-writer-wins semantics
// are pinned by tests). Caller must hold m.mu.
func (m *Manager) applyToolPrecedenceLocked(id domain.SessionID, harness domain.AgentHarness, cur domain.ActivityState, s ports.ActivitySignal) ports.ActivitySignal {
	if s.Event == "" {
		return s
	}
	suppressed := s
	suppressed.Valid = false

	fl := m.flights[id]
	ensure := func() *toolFlight {
		if fl == nil {
			fl = &toolFlight{inflight: map[string]string{}}
			m.flights[id] = fl
		}
		return fl
	}
	if harness == domain.HarnessKimi {
		if s.Event == "permission-request" || s.Event == "permission-resolved" {
			return ensure().applyKimiApproval(s)
		}
		if isTurnBoundaryEvent(s.Event) && fl != nil {
			// Settle observed requests, but keep completion evidence so delayed
			// callbacks cannot re-arm a wait or revive a finished turn.
			fl.settleKimiApprovals()
			fl.inflight = map[string]string{}
			fl.blockedCandidates = nil
			fl.blockedUnknown = false
			fl.cursorPending = nil
			return s
		}
	}

	// Tracking side effects happen regardless of what the state decision is.
	switch s.Event {
	case "pre-tool-use":
		if s.ToolUseID != "" {
			f := ensure()
			if len(f.inflight) >= maxInflightTools {
				f.inflight = map[string]string{}
			}
			f.inflight[s.ToolUseID] = s.ToolName
		}
	case "post-tool-use", "post-tool-use-failure", "post-tool-use-fail":
		if fl != nil {
			delete(fl.inflight, s.ToolUseID)
		}
	}

	switch {
	case s.State == domain.ActivityBlocked:
		if key, ok := cursorBeforeExecutionKey(s); ok {
			f := ensure()
			f.blockedCandidates = nil
			f.blockedUnknown = false
			if f.cursorPending == nil {
				f.cursorPending = map[string]int{}
			}
			f.cursorPending[key]++
			return s
		}
		// Entering (or re-asserting) blocked: track the dialog's identity.
		//
		// OpenCode's plugin forwards the blocked call's tool_use_id, and OpenCode
		// really can hold several dialogs at once (a batch of bash calls), so its
		// asks accumulate: the block waits for the LAST of them, and liveness is
		// preserved by the plugin's permission-resolved report on the last reply.
		// Every other ask keeps the single-candidate snapshot this path always
		// had — a fresh ask replaces the candidate — so a dialog whose tool never
		// posts (a denial that emits no post, or a lost post) cannot strand a
		// non-OpenCode session blocked past the next dialog.
		//
		// The permission payload of some adapters does not carry the blocking
		// tool's tool_use_id (only its name), so the tool can only be identified
		// unambiguously when EXACTLY ONE in-flight tool bears that name. With two
		// same-name tools in flight, a sibling's post could otherwise clear a
		// still-open dialog — the exact permission-bypass this change exists to
		// prevent.
		f := ensure()
		f.cursorPending = nil
		isOpenCode := harness == domain.HarnessOpenCode || harness == domain.HarnessOpenCodeV2
		accumulate := isOpenCode && s.Event == "permission-blocked"
		if cur != domain.ActivityBlocked || !isOpenCode {
			f.blockedUnknown = false
		}
		correlated := false
		if s.ToolUseID != "" {
			// An id in the inflight map identifies the blocked tool directly —
			// more precise than a name match, and it handles adapters whose
			// payloads use a different tool_name casing than their hooks
			// (e.g. Kimchi: "bash" in notifications vs "Bash" in hooks).
			if _, ok := f.inflight[s.ToolUseID]; ok {
				if !accumulate {
					f.blockedCandidates = nil
				}
				if f.blockedCandidates == nil {
					f.blockedCandidates = map[string]struct{}{}
				}
				f.blockedCandidates[s.ToolUseID] = struct{}{}
				correlated = true
			}
		}
		if !correlated && s.ToolName != "" && (!accumulate || s.ToolUseID == "") {
			matches, matchID := 0, ""
			for useID, name := range f.inflight {
				if name != s.ToolName {
					continue
				}
				matches, matchID = matches+1, useID
				if matches > 1 {
					break
				}
			}
			if matches == 1 {
				if !accumulate {
					f.blockedCandidates = nil
				}
				if f.blockedCandidates == nil {
					f.blockedCandidates = map[string]struct{}{}
				}
				f.blockedCandidates[matchID] = struct{}{}
				correlated = true
			}
		}
		if !correlated && accumulate {
			f.blockedUnknown = true
		} else if !correlated && (s.ToolUseID != "" || s.ToolName != "") {
			// A dialog carrying identity that matches nothing tracked — a child
			// session's ask, or an ask whose tool was never seen — cannot be
			// resolved by any post, so fail closed: no post clears this block and
			// only a turn boundary (including a permission resolution) can. An
			// identity-less Notification duplicate (Claude) carries neither field
			// and leaves already-tracked candidates alone.
			f.blockedCandidates = nil
		}
		return s

	case cur == domain.ActivityBlocked:
		// Paused on a decision: only a turn boundary or the correlated post
		// may change the state.
		switch {
		case isTurnBoundaryEvent(s.Event):
			delete(m.flights, id)
			return s
		default:
			if fl != nil {
				if key, ok := cursorResolvedExecutionKey(s); ok && fl.cursorPending[key] > 0 {
					if fl.cursorPending[key] == 1 {
						delete(fl.cursorPending, key)
					} else {
						fl.cursorPending[key]--
					}
					if len(fl.cursorPending) == 0 {
						delete(m.flights, id)
						return s
					}
					return suppressed
				}
				if _, tracked := fl.blockedCandidates[s.ToolUseID]; tracked && isPostToolUseEvent(s.Event) {
					// One of the tracked blocking tools finished. The dialog was
					// answered only when the LAST of them is done — an earlier
					// dialog may still be on screen, and keystrokes meant for the
					// agent would type into it.
					delete(fl.blockedCandidates, s.ToolUseID)
					if len(fl.blockedCandidates) == 0 && !fl.blockedUnknown {
						// Start from a clean slate so a later dialog in the same
						// turn begins fresh.
						fl.blockedCandidates = nil
						return s
					}
					return suppressed
				}
			}
			// Subagent/sibling tool traffic (including a same-name sibling when
			// the block was ambiguous), notification sub-types (idle_prompt,
			// agent_completed), and anything else that is not proof the dialog
			// closed.
			return suppressed
		}

	case cur.IsSticky() && isToolUseEvent(s.Event):
		// waiting_input: background tool traffic must not clear the "waiting
		// on the user" marker; only an explicit user/turn signal does.
		return suppressed

	default:
		if isTurnBoundaryEvent(s.Event) {
			delete(m.flights, id)
		}
		return s
	}
}

func (m *Manager) waitingInputEvents(next domain.SessionRecord, prevState domain.ActivityState, prevAt, now time.Time) []ports.TelemetryEvent {
	if m.telemetry == nil {
		return nil
	}
	projectID := next.ProjectID
	sessionID := next.ID
	var events []ports.TelemetryEvent
	// Entry/exit is measured on the needs-input family boundary (waiting_input
	// or blocked): the event names stay waiting_input_* for dashboard
	// continuity, the payload state distinguishes the two, and an in-family
	// transition emits neither event so dwell covers the whole pause.
	if !prevState.NeedsInput() && next.Activity.State.NeedsInput() && !next.IsTerminated {
		events = append(events, ports.TelemetryEvent{
			Name:       "ao.sessions.input_wait_started",
			Source:     "lifecycle",
			OccurredAt: now.UTC(),
			Level:      ports.TelemetryLevelInfo,
			ProjectID:  &projectID,
			SessionID:  &sessionID,
			Payload: map[string]any{
				"state": string(next.Activity.State),
			},
		})
	}
	if prevState.NeedsInput() && !next.Activity.State.NeedsInput() {
		payload := map[string]any{
			"state":     string(next.Activity.State),
			"dwell_ms":  now.Sub(prevAt).Milliseconds(),
			"exited_to": string(next.Activity.State),
		}
		events = append(events, ports.TelemetryEvent{
			Name:       "ao.sessions.input_wait_ended",
			Source:     "lifecycle",
			OccurredAt: now.UTC(),
			Level:      ports.TelemetryLevelInfo,
			ProjectID:  &projectID,
			SessionID:  &sessionID,
			Payload:    payload,
		})
	}
	return events
}

func (m *Manager) emitTelemetry(ctx context.Context, ev ports.TelemetryEvent) {
	if m.telemetry == nil {
		return
	}
	if ev.RequestID == "" {
		ev.RequestID = reqid.FromContext(ctx)
	}
	if ev.Name == "ao.sessions.input_wait_started" && ev.SessionID != nil {
		m.countWaitingInput(ctx, *ev.SessionID)
	}
	m.telemetry.Emit(ctx, ev)
}

func (m *Manager) emitNotification(ctx context.Context, intent *ports.NotificationIntent) {
	if intent == nil || m.notifications == nil {
		return
	}
	if err := m.notifications.Notify(ctx, *intent); err != nil {
		slog.Default().Warn("lifecycle: notification failed", "session", intent.SessionID, "type", intent.Type, "err", err)
	}
}

// resolveNotifications closes notifications the just-written facts made stale.
// Best-effort like emitNotification: a failed resolve must never fail the
// lifecycle write that produced it.
func (m *Manager) resolveNotifications(ctx context.Context, resolutions ...ports.NotificationResolution) {
	if m.notifications == nil {
		return
	}
	for _, res := range resolutions {
		if err := m.notifications.Resolve(ctx, res); err != nil {
			slog.Default().Warn(
				"lifecycle: notification resolve failed",
				"session", res.SessionID, "pr", res.PRURL, "type", res.Type, "err", err,
			)
		}
	}
}

// MarkChatReconnected adopts the same live provider after daemon replacement.
// Generation has already been claimed by Chat Service. Reconnection is not
// activity: preserve the activity, signal receipt, and user-visible update time.
func (m *Manager) MarkChatReconnected(ctx context.Context, id domain.SessionID, metadata domain.SessionMetadata) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok || rec.IsTerminated || rec.Mode != domain.SessionModeChat ||
		metadata.ProviderConversationID == "" || metadata.ProviderConversationID != rec.Metadata.ProviderConversationID ||
		metadata.ControllerGeneration == "" || metadata.ControllerGeneration != rec.Metadata.ControllerGeneration {
		return errors.Errorf("lifecycle: live Chat reconnect for %q no longer owns the session", id)
	}
	// There are no new lifecycle facts to persist. In particular, avoid a full
	// record write that could overwrite activity arriving during reconnection.
	return nil
}

// MarkSpawned marks a newly spawned or restored session live and stores runtime/workspace handles.
func (m *Manager) MarkSpawned(ctx context.Context, id domain.SessionID, metadata domain.SessionMetadata) error {
	return m.markSpawned(ctx, id, metadata, nil, nil, nil)
}

// MarkChatSpawned atomically marks a Chat controller live and publishes the
// fresh provider boundary reserved before the provider process connected.
func (m *Manager) MarkChatSpawned(
	ctx context.Context,
	id domain.SessionID,
	metadata domain.SessionMetadata,
	boundary domain.ConversationBranch,
) error {
	if boundary.ID == "" || boundary.ConversationID == "" || boundary.SessionID != id ||
		boundary.ProviderConversationID == "" || boundary.ProviderScopeID != boundary.ID ||
		metadata.ProviderConversationID != boundary.ProviderConversationID ||
		strings.TrimSpace(metadata.ControllerGeneration) == "" {
		return errors.Errorf("lifecycle: Chat provider boundary for %q has incomplete or mismatched ownership", id)
	}
	return m.markSpawned(ctx, id, metadata, &boundary, nil, nil)
}

// MarkChatSpawnedPrepared publishes native history together with its reserved
// provider boundary and lifecycle owner. The preparation callback is executed
// only by the storage transaction; no controller is registered and the session
// remains externally unavailable until the complete unit commits.
func (m *Manager) MarkChatSpawnedPrepared(
	ctx context.Context,
	id domain.SessionID,
	metadata domain.SessionMetadata,
	boundary domain.ConversationBranch,
	handoff *domain.ChatProviderHandoff,
	prepare func(context.Context) error,
) error {
	if prepare == nil {
		return errors.New("lifecycle: Chat provider-history preparation is missing")
	}
	if boundary.ID == "" || boundary.ConversationID == "" || boundary.SessionID != id ||
		boundary.ProviderConversationID == "" || boundary.ProviderScopeID != boundary.ID ||
		metadata.ProviderConversationID != boundary.ProviderConversationID ||
		strings.TrimSpace(metadata.ControllerGeneration) == "" {
		return errors.Errorf("lifecycle: Chat provider boundary for %q has incomplete or mismatched ownership", id)
	}
	return m.markSpawned(ctx, id, metadata, &boundary, handoff, prepare)
}

func (m *Manager) markSpawned(
	ctx context.Context,
	id domain.SessionID,
	metadata domain.SessionMetadata,
	boundary *domain.ConversationBranch,
	handoff *domain.ChatProviderHandoff,
	prepare func(context.Context) error,
) error {
	launchID := strings.TrimSpace(metadata.RuntimeLaunchID)
	reactivator, err := func() (sessionUsageReactivator, error) {
		m.mu.Lock()
		defer m.mu.Unlock()
		defer m.finishLaunchLocked(id, launchID)
		rec, ok, err := m.store.GetSession(ctx, id)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errors.Errorf("lifecycle: MarkSpawned for unknown session %q", id)
		}
		now := m.clock()
		// Resuming a stopped or hibernated process (for example on sidebar hover
		// warm-up, wake from sleep, or after an app restart) is not new
		// user-visible session activity.
		resumingExisting := !rec.IsTerminated && !rec.ProvisionState.IsProvisioning() &&
			(rec.Activity.State == domain.ActivityExited ||
				strings.TrimSpace(rec.Metadata.ProviderConversationID) != "" ||
				strings.TrimSpace(rec.Metadata.RuntimeLaunchID) != "")
		if rec.IsTerminated {
			rec.CleanupGeneration++
			delete(m.teardownAdmitted, id)
		}
		rec.IsTerminated = false
		rec.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}
		// Each spawn/restore must re-prove its hook pipeline: clear the receipt so
		// a relaunch with broken hooks degrades to no_signal instead of inheriting
		// a stale "signals worked once" fact.
		rec.FirstSignalAt = time.Time{}
		rec.Metadata = mergeMetadata(rec.Metadata, metadata)
		if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat &&
			strings.TrimSpace(metadata.ControllerGeneration) != "" {
			// A committed Chat controller is the sole session owner. Clear any
			// terminal identity retained by an older handoff/recovery build so it
			// cannot confuse runtime observation or a later daemon restart.
			rec.Metadata.RuntimeHandleID = ""
			rec.Metadata.RuntimeLaunchID = ""
		}
		if !resumingExisting || rec.UpdatedAt.IsZero() {
			rec.UpdatedAt = now
		}
		if boundary == nil {
			if err := m.store.UpdateSession(ctx, rec); err != nil {
				return nil, err
			}
		} else if prepare == nil {
			writer, ok := m.store.(chatSpawnStore)
			if !ok {
				return nil, errors.New("lifecycle: atomic Chat spawn persistence is unavailable")
			}
			if err := writer.CommitChatSpawn(ctx, rec, *boundary); err != nil {
				return nil, err
			}
		} else {
			writer, ok := m.store.(preparedChatSpawnStore)
			if !ok {
				return nil, errors.New("lifecycle: atomic Chat provider-history persistence is unavailable")
			}
			if err := writer.CommitChatSpawnPrepared(ctx, rec, *boundary, handoff, prepare); err != nil {
				return nil, err
			}
		}
		if rec.Harness == domain.HarnessKimi {
			// A successful spawn commits a new provider process generation. Its
			// approval callbacks must not inherit the prior launch's cache.
			delete(m.flights, id)
		}
		return m.usageReactivator, nil
	}()
	if err != nil {
		return err
	}
	reactivateSessionUsage(ctx, id, launchID, reactivator)
	return nil
}

// CommitControllerEpoch atomically changes which controller owns a live
// session. Session Manager coordinates the external-process saga, but only
// Lifecycle Manager is allowed to write the durable controller/activity facts.
// A false result means the expected source controller no longer owns the row.
// startFresh is accepted only with an empty native id; Session Manager sets it
// after an adapter proved the reserved id has no persisted conversation.
func (m *Manager) CommitControllerEpoch(
	ctx context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeConversationID string,
	startFresh bool,
) (bool, error) {
	return m.changeControllerEpoch(
		ctx, id, source, target, nativeConversationID, startFresh, false, false,
	)
}

// CommitControllerEpochArchivedChat is CommitControllerEpoch for a degraded
// identity-reset handoff: the source Chat may carry real messages and stays
// archived instead of proving its root untouched (upstream issue #7724).
func (m *Manager) CommitControllerEpochArchivedChat(
	ctx context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeConversationID string,
	startFresh bool,
) (bool, error) {
	return m.changeControllerEpoch(
		ctx, id, source, target, nativeConversationID, startFresh, false, true,
	)
}

// RestoreControllerEpoch rolls an incomplete handoff back to its source owner.
// It deliberately preserves replay checkpoint provenance: the target never
// became live, so a later strict retry must still prove the same checkpoint.
func (m *Manager) RestoreControllerEpoch(
	ctx context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeConversationID string,
	startFresh bool,
) (bool, error) {
	return m.changeControllerEpoch(
		ctx, id, source, target, nativeConversationID, startFresh, true, false,
	)
}

func (m *Manager) changeControllerEpoch(
	ctx context.Context,
	id domain.SessionID,
	source, target domain.SessionMode,
	nativeConversationID string,
	startFresh, restore, archivedChat bool,
) (bool, error) {
	if !source.Valid() || !target.Valid() || source == target {
		return false, errors.Errorf("lifecycle: invalid controller epoch %q -> %q", source, target)
	}
	nativeConversationID = strings.TrimSpace(nativeConversationID)
	if nativeConversationID == "" && !startFresh {
		return false, errors.Errorf("lifecycle: controller epoch for %q has no native conversation id", id)
	}
	if nativeConversationID != "" && startFresh {
		return false, errors.Errorf("lifecycle: fresh controller epoch for %q also supplied a native conversation id", id)
	}
	writer, ok := m.store.(controllerEpochStore)
	if !ok {
		return false, errors.Errorf("lifecycle: controller epoch persistence is unavailable")
	}

	m.mu.Lock()
	previous, found, err := m.store.GetSession(ctx, id)
	if err != nil {
		m.mu.Unlock()
		return false, err
	}
	if !found {
		m.mu.Unlock()
		return false, errors.Errorf("%w: %s", ports.ErrSessionNotFound, id)
	}
	if previous.IsTerminated || domain.NormalizeSessionMode(previous.Mode) != source {
		m.mu.Unlock()
		return false, nil
	}
	now := m.clock()
	var changed bool
	if restore {
		changed, err = writer.RestoreSessionControllerEpoch(
			ctx, id, source, target, nativeConversationID, now,
		)
	} else if archivedChat {
		changed, err = writer.CommitSessionControllerEpochArchivedChat(
			ctx, id, source, target, nativeConversationID, now,
		)
	} else {
		changed, err = writer.CommitSessionControllerEpoch(
			ctx, id, source, target, nativeConversationID, now,
		)
	}
	if err != nil || !changed {
		m.mu.Unlock()
		return changed, err
	}

	// Mirror the atomic store write for lifecycle side effects. MarkSpawned will
	// clear FirstSignalAt and attach the target's process generation once the new
	// controller is actually live.
	next := previous
	next.Mode = target
	next.Metadata.RuntimeHandleID = ""
	next.Metadata.RuntimeLaunchID = ""
	next.Metadata.AgentSessionID = nativeConversationID
	next.Metadata.AgentSessionIDLaunchID = ""
	next.Metadata.ProviderConversationID = nativeConversationID
	next.Metadata.ControllerGeneration = ""
	if !restore && target == domain.SessionModeTUI {
		// The checkpoint admitted the source Terminal transcript into Chat. Once
		// Chat hands ownership back, newer Chat turns are represented by AO's
		// durable high-water facts; retaining the old Terminal text would compare
		// it against the latest provider turn on the next round trip and fail a
		// valid replay closed. A new TUI main-turn hook establishes fresh text.
		next.Metadata.LatestUserPrompt = ""
		next.Metadata.LatestAssistantUpdate = ""
		next.Metadata.ConversationCheckpointState = domain.ConversationCheckpointEmpty
		next.Metadata.ConversationCheckpointGeneration = ""
		next.Metadata.ConversationCheckpointNativeID = ""
		next.Metadata.ConversationCheckpointTurnID = ""
		next.Metadata.ConversationCheckpointUnsettled = false
	}
	next.Activity = domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}
	next.UpdatedAt = now
	delete(m.flights, id)
	// The old runtime's open step never gets its post-hook; left in place it
	// would show as the new controller's current tool.
	delete(m.steps, id)
	resolutions := staleSessionResolutions(previous, next, now)
	waitingEvents := m.waitingInputEvents(
		next, previous.Activity.State, previous.Activity.LastActivityAt, now,
	)
	m.mu.Unlock()

	for _, ev := range waitingEvents {
		m.emitTelemetry(ctx, ev)
	}
	m.resolveNotifications(ctx, resolutions...)
	return true, nil
}

// MarkTerminated marks a session terminated. Runtime/workspace teardown is the
// caller's responsibility (see session_manager.Manager.Kill); this also reaps the
// session's Docker containers via the optional ContainerReaper (#2652) as its one
// built-in external side effect.
func (m *Manager) MarkTerminated(ctx context.Context, id domain.SessionID) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		rec, ok, err := m.store.GetSession(ctx, id)
		if err != nil || !ok {
			return err
		}
		if rec.IsTerminated {
			m.reapSessionContainers(ctx, id)
			return nil
		}

		launchID := rec.Metadata.RuntimeLaunchID
		sessionRevision := rec.Revision
		m.mu.Lock()
		finalizer := m.usageFinalizer
		m.mu.Unlock()
		finalizeCtx, cancelFinalize := usageFinalizeContext(ctx)
		finalizeSessionUsage(finalizeCtx, id, launchID, sessionRevision, finalizer)
		cancelFinalize()

		const (
			terminationChanged = iota
			terminationApplied
			terminationAlreadyApplied
			terminationLaunchChanged
		)
		outcome := terminationChanged
		err = m.mutate(ctx, id, func(cur domain.SessionRecord, now time.Time) (domain.SessionRecord, bool) {
			switch {
			case cur.IsTerminated:
				outcome = terminationAlreadyApplied
				return cur, false
			case cur.Metadata.RuntimeLaunchID != launchID:
				outcome = terminationLaunchChanged
				return cur, false
			case cur.Revision != sessionRevision:
				return cur, false
			default:
				cur.IsTerminated = true
				cur.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: now}
				delete(m.flights, id) // runs under m.mu (mutate holds it)
				delete(m.steps, id)
				delete(m.kimiChildren, id)
				outcome = terminationApplied
				return cur, true
			}
		})
		if err != nil {
			return err
		}
		switch outcome {
		case terminationApplied, terminationAlreadyApplied:
			if outcome == terminationApplied && m.agentEvents != nil && ports.StopReported(ctx) {
				m.agentEvents.SessionStopped(rec)
			}
			m.reapSessionContainers(ctx, id)
			return nil
		case terminationLaunchChanged:
			return errors.Errorf("lifecycle: runtime launch changed while terminating session %q", id)
		default:
			// A same-launch session write changed revision after usage was
			// finalized. Retry from a fresh snapshot so termination and usage
			// finalization commit against the same durable revision.
			continue
		}
	}
}

// reapSessionContainers is the container leg of #2652 (the container-owning
// counterpart to session_manager.Manager's cleanupAgentWorkspace): every
// MarkTerminated call - Kill, daemon-shutdown teardown, Cleanup,
// RetireForReplacement, and tracker-driven termination - funnels through
// here, so this single hook covers every terminal-state path rather than
// only explicit ao session kill. Best-effort: logged on failure, never
// returned, matching the rest of AO's terminal-state teardown. Standalone
// sessions have no project-level opt-out, so they use the default reap-enabled
// policy. For project sessions, a project-load error skips reaping rather than
// guessing - the package's stated bias is to spare on ambiguity, not to reap on
// it.
func (m *Manager) reapSessionContainers(ctx context.Context, id domain.SessionID) {
	// AO started this app itself, so no project setting keeps it.
	m.endApp(ctx, id)
	if m.containers == nil {
		return
	}
	if m.projects != nil {
		rec, ok, err := m.store.GetSession(ctx, id)
		if err != nil || !ok {
			slog.Default().Warn("lifecycle: container reap: session lookup failed, skipping", "session", id, "err", err)
			return
		}
		if !rec.IsStandalone() {
			project, ok, err := m.projects.GetProject(ctx, string(rec.ProjectID))
			if err != nil || !ok {
				slog.Default().Warn("lifecycle: container reap: project lookup failed or missing, skipping rather than guessing", "session", id, "project", rec.ProjectID, "err", err)
				return
			}
			if project.Config.ContainerReap.Disabled {
				return
			}
		}
	}
	removed, err := m.containers.ReapSessionContainers(ctx, id)
	if err != nil {
		slog.Default().Warn("lifecycle: container reap failed", "session", id, "err", err)
		return
	}
	if removed > 0 {
		slog.Default().Info("lifecycle: reaped session containers", "session", id, "removed", removed)
	}
}

// usageFinalizeReserve is the part of a bounded termination's time that usage
// finalization may not spend. Finalization waits for the usage collector, which
// a reconcile pass can hold for seconds; given the whole budget it left the
// terminated write an expired context, and an archive failed with
// "momentarily unavailable" after the agent had already stopped.
const usageFinalizeReserve = 5 * time.Second

// usageFinalizeContext bounds usage finalization so a caller with a deadline
// keeps usageFinalizeReserve for the terminated write. Finalization is best
// effort, and a caller without a deadline waits as before.
func usageFinalizeContext(ctx context.Context) (context.Context, context.CancelFunc) {
	deadline, ok := ctx.Deadline()
	if !ok {
		return ctx, func() {}
	}
	return context.WithDeadline(ctx, deadline.Add(-usageFinalizeReserve))
}

func finalizeSessionUsage(
	ctx context.Context,
	id domain.SessionID,
	expectedRuntimeLaunchID string,
	expectedSessionRevision int64,
	finalizer sessionUsageFinalizer,
) {
	if finalizer == nil {
		return
	}
	if err := finalizer.FinalizeSession(ctx, id, expectedRuntimeLaunchID, expectedSessionRevision); err != nil {
		slog.Default().Warn("lifecycle: finalize session usage before termination", "session", id, "err", err)
	}
}

func reactivateSessionUsage(
	ctx context.Context,
	id domain.SessionID,
	expectedRuntimeLaunchID string,
	reactivator sessionUsageReactivator,
) {
	if reactivator == nil {
		return
	}
	if err := reactivator.ReactivateSession(ctx, id, expectedRuntimeLaunchID); err != nil {
		slog.Default().Warn("lifecycle: reactivate session usage after launch", "session", id, "err", err)
	}
}

// sameActivity reports whether two activity signals describe the same state.
// LastActivityAt is intentionally ignored: same-state repeats (e.g. a stream
// of idle notifications) must not rewrite UpdatedAt or fan out a CDC event.
// LastActivityAt now marks when this state was first entered since the last
// transition, which is the timestamp a UI actually wants.
func sameActivity(a, b domain.Activity) bool {
	return a.State == b.State
}

func mergeMetadata(base, in domain.SessionMetadata) domain.SessionMetadata {
	if in.ImportSource != nil {
		source := *in.ImportSource
		base.ImportSource = &source
	}
	set := func(dst *string, v string) {
		if v != "" {
			*dst = v
		}
	}
	set(&base.Branch, in.Branch)
	set(&base.WorkspacePath, in.WorkspacePath)
	set(&base.WorkspaceRepoPath, in.WorkspaceRepoPath)
	set(&base.DiffBaseSHA, in.DiffBaseSHA)
	set(&base.DiffBaseRef, in.DiffBaseRef)
	set(&base.RuntimeHandleID, in.RuntimeHandleID)
	base.RuntimeLaunchID = in.RuntimeLaunchID
	set(&base.AgentSessionID, in.AgentSessionID)
	set(&base.AgentSessionIDLaunchID, in.AgentSessionIDLaunchID)
	set(&base.Prompt, in.Prompt)
	set(&base.LatestUserPrompt, in.LatestUserPrompt)
	if !in.LatestUserPromptAt.IsZero() {
		base.LatestUserPromptAt = in.LatestUserPromptAt
	}
	if !in.LatestAssistantUpdateAt.IsZero() {
		base.LatestAssistantUpdateAt = in.LatestAssistantUpdateAt
	}
	if !in.NativeIdentityObservedAt.IsZero() {
		base.NativeIdentityObservedAt = in.NativeIdentityObservedAt
	}
	set(&base.LatestAssistantUpdate, in.LatestAssistantUpdate)
	set(&base.NativeTranscriptPath, in.NativeTranscriptPath)
	set(&base.Model, in.Model)
	set(&base.Effort, in.Effort)
	set(&base.BrowserCapabilityVerifier, in.BrowserCapabilityVerifier)
	// The chat controller's resume handle. Without this a restart has no thread to
	// resume and the conversation is stranded — the provider still holds it, but
	// AO no longer knows its id.
	set(&base.ProviderConversationID, in.ProviderConversationID)
	// Assigned rather than set: a relaunch rotates the generation, and the whole
	// point is that the new value replaces the old one so events from the
	// controller this one superseded can be told apart.
	base.ControllerGeneration = in.ControllerGeneration
	return base
}

func applyActivityMetadata(meta *domain.SessionMetadata, signal ports.ActivitySignal) {
	if signal.AgentSessionID != "" {
		meta.AgentSessionID = signal.AgentSessionID
		meta.AgentSessionIDLaunchID = signal.LaunchID
		if signal.Timestamp.After(meta.NativeIdentityObservedAt) {
			meta.NativeIdentityObservedAt = signal.Timestamp
		}
	}
	if signal.TranscriptPath != "" {
		meta.NativeTranscriptPath = signal.TranscriptPath
	}
}
