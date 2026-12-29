package daemon

import (
	"context"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/activitydispatch"
	claudecodeagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/fx/herdr"
	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/container/dockerreap"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/runtime/runtimeselect"
	telemetryadapter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	workspacerouter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/router"
	scratchworkspace "github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/scratch"
	"github.com/aoagents/agent-orchestrator/backend/internal/artifactversions"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/lifecycle"
	activityobserver "github.com/aoagents/agent-orchestrator/backend/internal/observe/activity"
	artifactsobserver "github.com/aoagents/agent-orchestrator/backend/internal/observe/artifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/reaper"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reviewcore "github.com/aoagents/agent-orchestrator/backend/internal/review"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	reviewsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/review"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

const startupReconcileWorkers = 4

type notificationSink interface {
	Notify(context.Context, ports.NotificationIntent) error
	Resolve(context.Context, ports.NotificationResolution) error
}

// lifecycleStack owns the runtime reaper goroutine started with the lifecycle
// reducer. The reducer itself is only used for wiring observations into storage.
type lifecycleStack struct {
	// orchestratorTurnEnded hears each orchestrator turn that ends; set once wake outcomes exist.
	orchestratorTurnEnded *atomic.Pointer[func(domain.SessionRecord)]
	// LCM is the Lifecycle Manager (the canonical write path). It is exposed so
	// startSession can share the same reducer the reaper drives, rather than
	// standing up a second store+LCM pair that would diverge under writes.
	LCM *lifecycle.Manager
	// ArtifactVersions is the one artifact version capturer. The session
	// service deletes artifacts through it so a delete holds the capture lock.
	ArtifactVersions *artifactversions.Capturer
	runtimeReaper    *reaper.Reaper
	reaperStart      chan struct{}
	reaperStartOnce  sync.Once
	reaperDone       <-chan struct{}
	activityDone     <-chan struct{}
	turnFailureDone  <-chan struct{}
	nativeDone       <-chan struct{}
	artifactsDone    <-chan struct{}
	autoReviewDone   <-chan struct{}
	reviewDoneDone   <-chan struct{}
	scmDone          <-chan struct{}
	trackerDone      <-chan struct{}
	herdr            *herdr.Server
	automationDone   <-chan struct{}
	// activity is the activity observer. It polls only once
	// StartActivityObserver has given it the session manager's runtime
	// environment.
	activity          *activityobserver.Observer
	activityStart     chan struct{}
	activityStartOnce sync.Once
}

// startLifecycle constructs the Lifecycle Manager over the store and starts the
// reaper. The goroutine stops when ctx is cancelled; Stop waits for it to drain.
// The messenger is the per-daemon agent messenger the LCM uses to nudge agents
// in response to SCM observations (CI failure, review feedback, merge conflict).
// turnFailureIdleTick is how often the turn-failure observer looks while no
// turn is running; a session change brings it back to its 2 s tick at once.
const turnFailureIdleTick = 30 * time.Second

func startLifecycle(ctx context.Context, dataDir string, store *sqlite.Store, runtime ports.Runtime, messenger ports.AgentMessenger, notifier notificationSink, agentEvents ports.AgentEvents, telemetry ports.EventSink, agents ports.AgentResolver, logger *slog.Logger, sessionChanges <-chan struct{}) *lifecycleStack {
	orchestratorTurnEnded := &atomic.Pointer[func(domain.SessionRecord)]{}
	lcm := lifecycle.New(store, messenger,
		lifecycle.WithNotificationSink(notifier),
		lifecycle.WithTelemetry(telemetry),
		// One delivery recorder for every owner of a session end; services
		// reach it through lcm.DeliveryTelemetry().
		lifecycle.WithDeliveryTelemetry(deliverytelemetry.New(telemetry, store)),
		lifecycle.WithContainerReaper(dockerreap.New(), store),
		lifecycle.WithActiveSteering(activeTurnSteering(agents)),
		lifecycle.WithStartupSignalGate(startupSignalGatesInput(agents)),
		lifecycle.WithUrgentNudgeGate(urgentNudgeWaitingInputSafe(agents)),
		lifecycle.WithPromptReporting(activitydispatch.ReportsPrompts),
		lifecycle.WithDataDir(dataDir),
		lifecycle.WithAgentEvents(agentEvents),
		lifecycle.WithTurnRecorder(workerTurnRecorder{store: store, logger: logger, orchestratorTurnEnded: orchestratorTurnEnded}),
	)
	reaperStart := make(chan struct{})
	rp := reaper.New(lcm, store, runtime, reaper.Config{Logger: logger, StartAfter: reaperStart})
	activityStart := make(chan struct{})
	activityPoller := activityobserver.New(store, lcm, runtime, agents, activityobserver.Config{Logger: logger, DataDir: dataDir, StartAfter: activityStart, StartDelay: 11 * time.Second, Rechecks: lcm})
	turnFailurePoller := activityobserver.NewTurnFailureObserver(store, lcm, agents, activityobserver.TurnFailureConfig{
		Logger:     logger,
		Wake:       sessionChanges,
		IdleTick:   turnFailureIdleTick,
		StartDelay: 14 * time.Second,
	})
	nativeSessionPoller := activityobserver.NewNativeSessionObserver(store, lcm, agents, activityobserver.NativeSessionConfig{DataDir: dataDir, Logger: logger})
	herdrServer, err := herdr.Start(ctx, dataDir, lcm, logger)
	if err != nil {
		// fx treats reporting as best effort; an occupied or unavailable socket
		// must not prevent the daemon or ordinary agent sessions from starting.
		logger.Warn("fx Herdr listener unavailable", "error", err)
	}
	artifactVersions := artifactversions.New(store, dataDir, logger)
	artifactsPoller := artifactsobserver.New(store, lcm, artifactVersions, artifactsobserver.Config{Logger: logger, StartDelay: 6 * time.Second})
	return &lifecycleStack{
		orchestratorTurnEnded: orchestratorTurnEnded,
		LCM:                   lcm,
		ArtifactVersions:      artifactVersions,
		runtimeReaper:         rp,
		reaperStart:           reaperStart,
		reaperDone:            rp.Start(ctx),
		activityDone:          activityPoller.Start(ctx),
		turnFailureDone:       turnFailurePoller.Start(ctx),
		nativeDone:            nativeSessionPoller.Start(ctx),
		herdr:                 herdrServer,
		artifactsDone:         artifactsPoller.Start(ctx),
		activity:              activityPoller,
		activityStart:         activityStart,
	}
}

// startupSignalGatesInput resolves whether an adapter promises that its first
// hook proves native TUI startup dialogs have cleared. Unknown and hookless
// adapters remain ungated.
func startupSignalGatesInput(agents ports.AgentResolver) func(domain.AgentHarness) bool {
	return func(harness domain.AgentHarness) bool {
		if agents == nil {
			return false
		}
		agent, ok := agents.Agent(harness)
		if !ok {
			return false
		}
		signaler, ok := agent.(ports.StartupInputReadinessSignaler)
		return ok && signaler.FirstSignalProvesInputReady()
	}
}

// urgentNudgeWaitingInputSafe resolves whether an adapter reports a permission
// dialog AS blocked (ports.BlockedActivitySignaler) rather than as
// waiting_input. Only then is an urgent merge-conflict nudge safe to paste at a
// waiting_input prompt — a harness like codex, which maps permission-request to
// waiting_input and opts out of the signal, must not receive that unsolicited
// write while it could be sitting on a masked decision. Unknown and opted-out
// adapters answer false, so lifecycle withholds the urgent nudge there.
func urgentNudgeWaitingInputSafe(agents ports.AgentResolver) func(domain.AgentHarness) bool {
	return func(harness domain.AgentHarness) bool {
		if agents == nil {
			return false
		}
		agent, ok := agents.Agent(harness)
		if !ok {
			return false
		}
		signaler, ok := agent.(ports.BlockedActivitySignaler)
		return ok && signaler.EmitsBlockedActivity()
	}
}

// ReconcileRuntime runs the same conservative runtime/workload observation as
// the periodic reaper. The daemon calls it after session-manager reconciliation
// so exits missed while AO was stopped are folded after the startup check has
// kept those sessions stopped and resumable. The periodic loop starts after it.
func (l *lifecycleStack) ReconcileRuntime(ctx context.Context) error {
	return l.runtimeReaper.Tick(ctx)
}

// StartReaperLoop lets the periodic reaper run. The boot goroutine defers it,
// so it runs after ReconcileRuntime, and a panic before that pass cannot leave
// the reaper off for good.
func (l *lifecycleStack) StartReaperLoop() {
	l.reaperStartOnce.Do(func() { close(l.reaperStart) })
}

// StartActivityObserver installs the session environment for native-identity
// lookups, then lets the activity observer poll. Installing it first means no
// state change is read, and its native identity resolved, without the
// session's project-level settings or credentials; a steady session would not
// be looked up again.
func (l *lifecycleStack) StartActivityObserver(env activityobserver.SessionEnvFunc) {
	if l.activity == nil {
		return
	}
	if env != nil {
		l.activity.SetSessionEnv(env)
	}
	if l.activityStart != nil {
		l.activityStartOnce.Do(func() { close(l.activityStart) })
	}
}

// activeTurnSteering resolves the per-harness active-turn steering capability
// from the agent adapters, so lifecycle policy consumes an adapter-declared
// capability instead of knowing harness-specific terminal semantics. An
// unresolvable harness, or one whose adapter does not declare the capability,
// answers false.
func activeTurnSteering(agents ports.AgentResolver) func(domain.AgentHarness) bool {
	return func(harness domain.AgentHarness) bool {
		if agents == nil {
			return false
		}
		agent, ok := agents.Agent(harness)
		if !ok {
			return false
		}
		steerer, ok := agent.(ports.ActiveTurnSteerer)
		return ok && steerer.SteersActiveTurn()
	}
}

// Stop waits for the reaper goroutine to exit. The caller must cancel the ctx
// passed to startLifecycle before calling Stop.
func (l *lifecycleStack) Stop() {
	if l.herdr != nil {
		l.herdr.Stop()
	}
	<-l.reaperDone
	if l.activityDone != nil {
		<-l.activityDone
	}
	if l.turnFailureDone != nil {
		<-l.turnFailureDone
	}
	if l.nativeDone != nil {
		<-l.nativeDone
	}
	if l.artifactsDone != nil {
		<-l.artifactsDone
	}
	if l.autoReviewDone != nil {
		<-l.autoReviewDone
	}
	if l.reviewDoneDone != nil {
		<-l.reviewDoneDone
	}
	if l.scmDone != nil {
		<-l.scmDone
	}
	if l.trackerDone != nil {
		<-l.trackerDone
	}
	if l.automationDone != nil {
		<-l.automationDone
	}
}

// sessionLifecycle is the narrow surface of sessionmanager.Manager used for
// boot/shutdown wiring. A minimal interface keeps the daemon testable without
// depending on the concrete manager type.
//
// SaveAndTeardownAll is deliberately ABSENT from this interface so the daemon
// cannot remove worktrees on shutdown. Explicit desktop quit may stop agent
// processes; ordinary daemon replacement still preserves them for adoption.
type sessionLifecycle interface {
	Reconcile(ctx context.Context) error
	WriteProjectFiles(ctx context.Context, projectID domain.ProjectID) error
	RefreshReposFiles(ctx context.Context) error
	SetOwnedRootRepairer(repairer sessionmanager.OwnedRootRepairer)
	ReconcileStartupSafety(ctx context.Context) error
	ReconcileBackground(ctx context.Context) error
	HibernateIdleChats(ctx context.Context) error
	HibernateIdleSubagents(ctx context.Context) error
	// ReconcileWorkspaceCleanup finishes interrupted workspace cleanups and
	// records sessions with nothing left on disk; it never deletes a worktree
	// the user has not asked to remove.
	ReconcileWorkspaceCleanup(ctx context.Context) error
	RefreshStaleChats(ctx context.Context, minIdle time.Duration) error
	RefreshStaleTerminals(ctx context.Context, minIdle time.Duration) error
	BusyHarnessSessions(ctx context.Context, harness domain.AgentHarness) ([]domain.SessionWait, error)
	StopHarnessSessions(ctx context.Context, harness domain.AgentHarness) ([]domain.SessionID, error)
	ResumeHarnessSessions(ctx context.Context, ids []domain.SessionID) error
	// SessionRuntimeEnv feeds the activity observer's native-identity
	// lookups the environment each session's agent runs in.
	SessionRuntimeEnv(ctx context.Context, rec domain.SessionRecord) (map[string]string, error)
	SetVersionTelemetry(sink ports.EventSink)
	SetVersionRefreshPolicy(policy func() sessionmanager.VersionRefreshPolicy)
	SetComputerUseEnabled(enabled func(context.Context) bool)
	SetOrchestratorMode(mode func(context.Context) (domain.OrchestratorMode, error))
	RefreshOrchestratorPrompts(ctx context.Context, projectID domain.ProjectID) error
	RefreshOrchestratorPromptsAfterStart(ctx context.Context) error
	MoveTerminalOrchestratorsToChat(ctx context.Context) error
	SetSessionConnectors(servers func(context.Context, sessionmanager.SessionConnectorsInput) []ports.ChatMCPServerConfig)
	SetAOMCP(server func(sessionID, computerUseTarget string) (ports.ChatMCPServerConfig, bool))
	SetComputerUseRemote(target func(context.Context) (hostID, label string))
	SetComputerUseBinding(bind func(sessionID, target string))
	SetComputerUseSessionTarget(target func(ctx context.Context, sessionID string) (hostID, label string, ok bool))
	SetDevicesOffered(offered func() bool)
	SetCommitAttributionEnabled(enabled func(context.Context) bool)
	SetSkillSharingEnabled(enabled func(context.Context) bool)
	SetBrowserScripts(enabled func(context.Context) bool, available func() bool)
	SetBackgroundCIEnabled(enabled func(context.Context) bool)
	SetClaudeInChrome(mode func(context.Context) domain.ClaudeInChromeMode, enabled func(domain.ClaudeInChromeMode, map[string]string, string) bool)
	SetClaudeHistory(root string, enabled func(context.Context) bool, applyAutoMemory func(env map[string]string, projectPath, workspacePath string))
	RefreshClaudeInChrome(ctx context.Context)
	ClaudeInChromeProgress() domain.ClaudeInChromeProgress
	RetryVersionMoves(ctx context.Context) error
	// ResumeAfterQuit starts the agents the last desktop quit stopped mid-turn
	// again and asks each to continue; the version refresh sweep drives it.
	ResumeAfterQuit(ctx context.Context) error
	// NoteInterruptedWork records the sessions the last run left mid-turn and
	// the orchestrators it left running, by a quit or a crash, for
	// ResumeAfterQuit. It runs once at startup, before agents are marked exited.
	NoteInterruptedWork(ctx context.Context) error
	ObserveChatVersionSwitch(id domain.SessionID, version, result string)
	MarkHarnessUpdated(ctx context.Context, harness domain.AgentHarness, version string, at time.Time) error
	CountStaleBinarySessions(ctx context.Context) (map[domain.AgentHarness]int64, error)
	RestoreAll(ctx context.Context) error
	WaitBackgroundWorkers(ctx context.Context) error
	WaitAgentSwitchWorkers(ctx context.Context) error
	StopAgentsForQuit(ctx context.Context) error
	StopOrchestratorsForQuit(ctx context.Context) error
	ActiveWorkerIDs(ctx context.Context) ([]domain.SessionID, error)
	ForceStopWorkersForShutdown(ctx context.Context, dataDir string, hostRoot func(domain.SessionID) (ports.ProcessRoot, bool)) ([]sessionmanager.TerminationReceipt, error)
	Kill(ctx context.Context, id domain.SessionID) (bool, error)
	KillMerged(ctx context.Context, id domain.SessionID, owner domain.SessionControllerOwner) (bool, error)
	HoldsArchive(ctx context.Context, id domain.SessionID) bool
	StopTUITurn(ctx context.Context, id domain.SessionID) error
	Send(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment) error
	SendWithClientMessageID(ctx context.Context, id domain.SessionID, message, clientMessageID string) error
	SendAutomationPrompt(ctx context.Context, id domain.SessionID, message, clientMessageID, automationName, ownerID string) error
	// SetShellTerminalCloser late-binds Kill/Cleanup to close a session's
	// scoped shell terminals before its worktree is torn down. shellterm.Service
	// is built after Session Manager during boot (see startShellTerminals), so
	// this cannot be a constructor argument.
	SetShellTerminalCloser(closer sessionmanager.ShellTerminalCloser)
	// AcquireSessionInput holds direct terminal writes across the actual pane
	// write while ownership may move between provider processes.
	AcquireSessionInput(id domain.SessionID) (release func(), ok bool)
	// SessionMutationInProgress suppresses observation-driven termination while
	// Session Manager deliberately replaces or relaunches a provider process.
	SessionMutationInProgress(id domain.SessionID) bool
	// SetTerminalInputGate prevents mux input from racing a TUI-to-Chat handoff.
	SetTerminalInputGate(gate sessionmanager.TerminalInputGate)
	// SetReviewerTerminator late-binds worker lifecycle teardown to the review
	// service, which is built alongside the controller-facing service below.
	SetReviewerTerminator(terminator sessionmanager.ReviewerTerminator)
	// SetHarnessUseGate prevents lifecycle operations from racing a harness
	// executable replacement.
	SetHarnessUseGate(gate sessionmanager.HarnessUseGate)
	// SetImportArchiveRefresher rereads an imported conversation before its
	// first open, using the same import service the REST surface serves.
	SetImportArchiveRefresher(refresher sessionmanager.ImportArchiveRefresher)
	// PersistChatModel records the model the user picked in ChatUI onto the
	// session's durable metadata before the next prompt routes. A later TUI
	// rebuild reads it back so ChatUI model changes survive the handoff.
	PersistChatModel(ctx context.Context, id domain.SessionID, model string) error
	PersistChatEffort(ctx context.Context, id domain.SessionID, effort string) error
}

// sessionLifecycleMessenger adapts sessionLifecycle to ports.AgentMessenger so
// the fully-wired manager can replace the boot-time pane messenger once ready.
// None of the daemon-internal sends this feeds (interface-transition drains,
// lifecycle nudges) carry an attachment, so it is always nil here; the
// attachment-aware send path only exists at the HTTP /send endpoint.
type sessionLifecycleMessenger struct {
	sessionLifecycle
}

func (m sessionLifecycleMessenger) Send(ctx context.Context, id domain.SessionID, message string) error {
	if clientMessageID := ports.ClientMessageIDFromContext(ctx); clientMessageID != "" {
		return m.SendWithClientMessageID(ctx, id, message, clientMessageID)
	}
	return m.sessionLifecycle.Send(ctx, id, message, nil)
}

// telemetryEmitsSpawned reports whether the ao.sessions.spawned carrier event can
// reach a sink under this config: product telemetry on and the event not on the
// kill switch. When it cannot, session wiring leaves the GitHub identity resolver
// nil so a spawn never makes a GitHub call whose only purpose is a dropped event.
// This mirrors newTelemetrySink, which returns a NoopSink under the same off
// condition, so the non-nil NoopSink never reaches an unnecessary resolve.
func telemetryEmitsSpawned(cfg config.Config) bool {
	if !cfg.Telemetry.Events {
		return false
	}
	return !telemetryadapter.EventDenied(cfg.Telemetry.DisabledEvents, "ao.sessions.spawned")
}

// startSession builds the controller-facing session service: a session manager
// over the selected runtime, routed git/scratch workspaces, the shared store +
// LCM, the per-session agent resolver, and the agent messenger. The tracker is
// built once by the caller (Run) and shared with the intake observer; it may
// be nil (no usable credentials) — the service's nil-guard handles that
// (issue #2685). The returned service is mounted at httpd APIDeps.Sessions.
// It also returns the manager so the caller can wire Reconcile into the boot
// sequence.
func startSession(ctx context.Context, cfg config.Config, runtime runtimeselect.Runtime, store *sqlite.Store, lcm *lifecycle.Manager, artifactVersions *artifactversions.Capturer, messenger ports.AgentMessenger, telemetry ports.EventSink, notifications notificationSink, agents ports.AgentResolver, agentReadiness ports.AgentReadinessProvider, previewLifecycle sessionmanager.PreviewLifecycle, browserLifecycle sessionmanager.BrowserLifecycle, browserCapabilities sessionmanager.BrowserCapabilityIssuer, chat sessionmanager.ChatLauncher, reviewerRecoveryDone <-chan struct{}, defaults sessionmanager.SessionModeDefaults, tracker ports.Tracker, codexOperationGate ports.CodexOperationGate, reviewers *reviewer.Resolver, reviewRefresher reviewsvc.ThreadRefresher, reviewerAccounts reviewcore.ReviewerAccountEnv, log *slog.Logger) (*sessionsvc.Service, reviewsvc.Manager, sessionLifecycle, error) {
	gitWS, err := gitworktree.New(gitworktree.Options{
		// Per-session worktrees live under the data dir, so a single AO_DATA_DIR
		// override moves all durable per-user state together.
		ManagedRoot: filepath.Join(cfg.DataDir, "worktrees"),
		// Resolve each project's source repo from the projects table, so a
		// session spawned for a registered project materialises its worktree off
		// that repo. Unregistered projects fail loudly.
		RepoResolver: projectRepoResolver{store: store},
		Logger:       log,
	})
	if err != nil {
		return nil, nil, nil, errors.Errorf("session workspace: %w", err)
	}
	scratchWS, err := scratchworkspace.New(scratchworkspace.Options{
		ManagedRoot: filepath.Join(cfg.DataDir, "worktrees"),
		// Retired bot sessions became Scratchpad workers and keep their
		// folders under <data>/bots, so they can still restore.
		RetiredRoots: []string{filepath.Join(cfg.DataDir, "bots")},
	})
	if err != nil {
		return nil, nil, nil, errors.Errorf("scratch session workspace: %w", err)
	}
	ws := workspacerouter.New(workspacerouter.Deps{
		Git:      gitWS,
		Scratch:  scratchWS,
		Projects: store,
	})
	mgr := sessionmanager.New(sessionmanager.Deps{
		Runtime:             runtime,
		Agents:              agents,
		Workspace:           ws,
		Store:               store,
		Messenger:           messenger,
		Chat:                chat,
		Defaults:            defaults,
		Lifecycle:           lcm,
		Preview:             previewLifecycle,
		Browser:             browserLifecycle,
		BrowserCapabilities: browserCapabilities,
		AgentBrowserURL:     cfg.AgentBrowserURL,
		DataDir:             cfg.DataDir,
		RunFilePath:         cfg.RunFilePath,
		BackgroundContext:   ctx,
		Logger:              log,
		ReconcileWorkers:    startupReconcileWorkers,
		CodexOperationGate:  codexOperationGate,
		TerminateOnPRMerge:  cfg.TerminateOnPRMerge,
	})
	mgr.SetAgentReadiness(agentReadiness)
	scmProvider := newMultiSCMProvider(cfg.GitLab, log)
	// Attach the operator's GitHub login to product telemetry only when its carrier
	// event can actually be sent, and guard the typed nil from newMultiSCMProvider
	// so the interface stays nil (degrading to anonymous) rather than wrapping a
	// nil pointer.
	var githubIdentity ports.ScopedIdentityResolver
	if scmProvider != nil && telemetryEmitsSpawned(cfg) {
		githubIdentity = scmProvider
	}
	deps := sessionsvc.Deps{
		Manager:           mgr,
		Store:             store,
		PRClaimer:         store,
		SCM:               scmProvider,
		DataDir:           cfg.DataDir,
		Tracker:           tracker,
		Telemetry:         telemetry,
		Milestones:        installMilestones(cfg),
		Delivery:          lcm.DeliveryTelemetry(),
		Logger:            log,
		BackgroundContext: ctx,
		AgentReadiness:    agentReadiness,
		GithubIdentity:    githubIdentity,
		// no_signal only makes sense for harnesses with complete lifecycle signal
		// coverage; partial callbacks cannot prove that silence is abnormal.
		SignalCapable:        activitydispatch.FullySupportsHarness,
		OutputTypeReconciler: lcm,
		ArtifactDeleter:      artifactVersions,
		ShareLinks:           sessionartifacts.NewShareLinks(cfg.DataDir, cfg.CloudControlPlaneURL),
	}
	// Guard the typed nil some tests pass, so reads list files by path instead.
	if artifactVersions != nil {
		deps.ArtifactTracker = artifactVersions
		mgr.SetArtifactScanner(artifactVersions)
	}
	sessionSvc := sessionsvc.NewWithDeps(deps)
	mgr.SetBranchStateRecorder(sessionSvc)
	// Triggering a review spawns a reviewer over the worker's worktree, resolved
	// from the reviewer registry (distinct from the worker agent set). The
	// reviewer posts its review to the PR itself, so the service needs no SCM
	// writer.
	if reviewers == nil {
		if reviewers, err = reviewer.NewResolver(); err != nil {
			return nil, nil, nil, errors.Errorf("reviewer resolver: %w", err)
		}
	}
	reviewerChat, _ := chat.(reviewcore.ReviewerChatController)
	var isolateClaudeHistory func(context.Context) bool
	if toggle, ok := defaults.(interface {
		IsolateClaudeHistoryEnabled(context.Context) bool
	}); ok {
		isolateClaudeHistory = toggle.IsolateClaudeHistoryEnabled
	}
	var isSavedClaudeAccount func(context.Context, domain.SessionID) (bool, error)
	if accounts, ok := reviewerAccounts.(interface {
		IsSavedClaudeAccount(context.Context, domain.SessionID) (bool, error)
	}); ok {
		isSavedClaudeAccount = accounts.IsSavedClaudeAccount
	}
	reviewEngine := reviewcore.New(reviewcore.Deps{
		// The manager's installer gate is bound after the installer is built.
		HarnessUse: mgr,
		Store:      store,
		Sessions:   store,
		PRs:        store,
		Projects:   store,
		RuleFiles:  gitWS,
		Launcher: reviewcore.NewLauncher(reviewers, runtime, cfg.DataDir,
			reviewcore.WithRunFilePath(cfg.RunFilePath),
			reviewcore.WithAgentAuth(reviewerAgentAuth{readiness: agentReadiness}),
			reviewcore.WithAccountEnv(reviewerAccounts),
			reviewcore.WithClaudeAutoMemory(claudecodeagent.ApplyAutoMemoryEnv),
			reviewcore.WithReviewerChat(reviewerChat)),

		InstalledReviewer:    installedReviewer(agentReadiness),
		ResolveConfig:        reviewerConfigResolver(mgr),
		ClaudeHistoryRoot:    filepath.Join(cfg.StateDir, "claude-history"),
		IsolateClaudeHistory: isolateClaudeHistory,
		IsSavedClaudeAccount: isSavedClaudeAccount,
		ChatRecoveryDone:     reviewerRecoveryDone,
		// The reaper's first pass settles runs a previous daemon left active.
		AwaitBootPass: true,
	})
	reviewOpts := []reviewsvc.Option{
		reviewsvc.WithTelemetry(telemetry),
		reviewsvc.WithNotificationSink(notifications),
		reviewsvc.WithCodexAccountOperationGate(codexOperationGate),
	}
	if lcm != nil {
		reviewOpts = append(reviewOpts, reviewsvc.WithReviewDoneNotifier(lcm))
	}
	if scmProvider != nil {
		reviewOpts = append(reviewOpts,
			reviewsvc.WithReviewRequester(scmProvider),
			reviewsvc.WithReviewResolver(scmProvider),
		)
	}
	reviewOpts = append(reviewOpts, reviewsvc.WithPRRefresher(reviewPRRefresher{sessions: sessionSvc}))
	if reviewRefresher != nil {
		reviewOpts = append(reviewOpts, reviewsvc.WithThreadRefresher(reviewRefresher))
	}
	reviewSvc := reviewsvc.New(reviewEngine, store, reviewOpts...)
	mgr.SetReviewerTerminator(reviewSvc)
	return sessionSvc, reviewSvc, mgr, nil
}

// runtimeMessageSender is the narrow part of the concrete runtime needed by
// ao send. conpty.Runtime implements this via SendMessage.
type runtimeMessageSender interface {
	SendMessage(ctx context.Context, handle ports.RuntimeHandle, message string) error
}

// runtimeMessenger sends the user's message directly to the session's live
// runtime pane. The HTTP controller has already validated and sanitized the
// message body; this adapter only resolves the stored runtime handle.
type terminalMessageAdmission struct {
	sync.Mutex
	pending  string
	baseline string
	handleID string
	launchID string
}

const terminalAdmissionCaptureLines = 200

type runtimeMessenger struct {
	store      *sqlite.Store
	runtime    runtimeMessageSender
	agents     ports.AgentResolver
	inputLocks *sync.Map
}

func (m runtimeMessenger) Send(ctx context.Context, id domain.SessionID, message string) error {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok {
		return errors.Errorf("session %s: %w", id, sessionmanager.ErrNotFound)
	}
	if rec.IsTerminated {
		return errors.Errorf("session %s: %w", id, sessionmanager.ErrTerminated)
	}
	if m.agents != nil {
		agent, found := m.agents.Agent(rec.Harness)
		if policy, supports := agent.(interface{ ValidateTerminalMessage(string, string) error }); found && supports {
			lock, _ := m.inputLocks.LoadOrStore(id, &terminalMessageAdmission{})
			admission, validAdmission := lock.(*terminalMessageAdmission)
			if !validAdmission {
				return errors.Errorf("session %s: invalid input admission state", id)
			}
			admission.Lock()
			defer admission.Unlock()
			reader, supports := m.runtime.(interface {
				GetStyledOutput(context.Context, ports.RuntimeHandle, int) (string, error)
			})
			if !supports {
				return errors.Errorf("session %s: current rendered terminal unavailable", id)
			}
			screen, err := reader.GetStyledOutput(ctx, ports.RuntimeHandle{ID: rec.Metadata.RuntimeHandleID}, terminalAdmissionCaptureLines)
			if err != nil {
				return err
			}
			witness, hasWitness := agent.(interface {
				TerminalMessageObserved(string, string, string) bool
			})
			if admission.pending != "" && (admission.handleID != rec.Metadata.RuntimeHandleID || admission.launchID != rec.Metadata.RuntimeLaunchID) {
				admission.pending = ""
			}
			if admission.pending != "" {
				if !hasWitness || !witness.TerminalMessageObserved(admission.pending, admission.baseline, screen) {
					// Admission resets only on a new runtime handle or launch, so name the
					// recovery instead of looking like a transient failure.
					return errors.Errorf("session %s: prior terminal submission remains unconfirmed; check the terminal, then kill and restore the session to resume Orchestrator input", id)
				}
				admission.pending = ""
			}
			if err := policy.ValidateTerminalMessage(screen, message); err != nil {
				return err
			}
			current, exists, err := m.store.GetSession(ctx, id)
			if err != nil {
				return err
			}
			if !exists || current.IsTerminated || current.Metadata.RuntimeHandleID != rec.Metadata.RuntimeHandleID || current.Metadata.RuntimeLaunchID != rec.Metadata.RuntimeLaunchID {
				return errors.Errorf("session %s: runtime changed before input", id)
			}
			admission.pending = message
			admission.baseline = screen
			admission.handleID = rec.Metadata.RuntimeHandleID
			admission.launchID = rec.Metadata.RuntimeLaunchID
			if err := m.runtime.SendMessage(ctx, ports.RuntimeHandle{ID: rec.Metadata.RuntimeHandleID}, message); err != nil {
				// A runtime may report an error after applying input, so a failed write
				// stays pending until a native witness or a new runtime generation.
				return errors.Errorf("session %s: terminal submission may have been written: %w", id, err)
			}
			// A socket write acknowledgement precedes native acceptance. Hold admission
			// until the adapter witnesses submission through busy chrome or a committed
			// transcript echo; an unrelated idle redraw cannot release admission.
			deadline := time.NewTimer(2 * time.Second)
			defer deadline.Stop()
			ticker := time.NewTicker(20 * time.Millisecond)
			defer ticker.Stop()
			for {
				frame, captureErr := reader.GetStyledOutput(ctx, ports.RuntimeHandle{ID: rec.Metadata.RuntimeHandleID}, terminalAdmissionCaptureLines)
				if captureErr == nil && hasWitness && witness.TerminalMessageObserved(message, admission.baseline, frame) {
					admission.pending = ""
					return nil
				}
				select {
				case <-ctx.Done():
					return errors.Errorf("session %s: terminal submission written but unconfirmed: %w", id, ctx.Err())
				case <-deadline.C:
					return errors.Errorf("session %s: terminal submission written but native echo unconfirmed; do not automatically retry", id)
				case <-ticker.C:
				}
			}

		}
	}
	handleID := rec.Metadata.RuntimeHandleID
	if handleID == "" {
		return errors.Errorf("session %s: %w", id, sessionmanager.ErrIncompleteHandle)
	}
	return m.runtime.SendMessage(ctx, ports.RuntimeHandle{ID: handleID}, message)
}

// newSessionMessenger assembles the per-daemon agent messenger. For now, ao
// send is intentionally minimal: submit the message to the live runtime pane.
func newSessionMessenger(store *sqlite.Store, runtime runtimeMessageSender, _ *slog.Logger, resolvers ...ports.AgentResolver) ports.AgentMessenger {
	var agents ports.AgentResolver
	if len(resolvers) > 0 {
		agents = resolvers[0]
	}
	return runtimeMessenger{store: store, runtime: runtime, agents: agents, inputLocks: &sync.Map{}}
}

// modeAwareMessenger lets lifecycle start before the session manager while
// ensuring every reaction crosses the same persisted-mode dispatcher as an
// explicit `ao send`. A send in the short boot window waits for Bind instead of
// falling through to the terminal runtime, which would be wrong for Chat sessions.
type modeAwareMessenger struct {
	mu     sync.RWMutex
	target ports.AgentMessenger
	ready  chan struct{}
	once   sync.Once
}

func newModeAwareMessenger() *modeAwareMessenger {
	return &modeAwareMessenger{ready: make(chan struct{})}
}

func (m *modeAwareMessenger) Bind(target ports.AgentMessenger) {
	m.mu.Lock()
	m.target = target
	m.mu.Unlock()
	m.once.Do(func() { close(m.ready) })
}

func (m *modeAwareMessenger) Send(ctx context.Context, id domain.SessionID, message string) error {
	m.mu.RLock()
	target := m.target
	m.mu.RUnlock()
	if target == nil {
		select {
		case <-m.ready:
		case <-ctx.Done():
			return ctx.Err()
		}
		m.mu.RLock()
		target = m.target
		m.mu.RUnlock()
	}
	if target == nil {
		return errors.Errorf("mode-aware lifecycle messenger bound without a target")
	}
	return target.Send(ctx, id, message)
}

// buildAgentRegistry returns a registry populated with the agent adapters the
// daemon ships, keyed by manifest id. Registration only fails on an
// empty/duplicate id — a programmer error, not a runtime condition.
// The shipped adapter list lives in the adapters/agent/registry package
// (registry.Constructors). Adding a new harness is a one-line edit there.
func buildAgentRegistry() (*adapters.Registry, error) {
	return agentregistry.Build()
}

// agentRegistry adapts the generic adapter Registry to ports.AgentResolver: it
// maps a session's harness onto the registered adapter of the same id and
// asserts that adapter drives an agent. Empty harnesses are invalid at the
// session manager boundary and deliberately do not resolve here.
type agentRegistry struct {
	reg *adapters.Registry
}

var _ ports.AgentResolver = agentRegistry{}

func (a agentRegistry) Agent(harness domain.AgentHarness) (ports.Agent, bool) {
	adapter, ok := a.reg.Get(string(harness))
	if !ok {
		return nil, false
	}
	agent, ok := adapter.(ports.Agent)
	return agent, ok
}

func installedReviewer(readiness ports.AgentReadinessProvider) func(context.Context, domain.ReviewerHarness, bool) domain.ReviewerHarness {
	return func(ctx context.Context, harness domain.ReviewerHarness, saved bool) domain.ReviewerHarness {
		agent := domain.AgentHarness(harness)
		if readiness == nil || domain.OtherOpenCode(agent) == "" {
			return harness
		}
		if saved {
			agent = ports.SavedOpenCode(ctx, readiness, agent)
		}
		snapshot, err := readiness.EnsureAgentReadiness(ctx, string(agent), domain.AgentReadinessPurposeLaunch)
		if err != nil || snapshot.ID == "" {
			return harness
		}
		return domain.ReviewerHarness(snapshot.ID)
	}
}

func reviewerConfigResolver(mgr *sessionmanager.Manager) func(context.Context, reviewcore.ConfigRequest) (domain.AgentConfig, error) {
	return func(ctx context.Context, req reviewcore.ConfigRequest) (domain.AgentConfig, error) {
		mode := domain.SessionModeTUI
		if req.InterfaceMode == domain.ReviewerInterfaceChat {
			mode = domain.SessionModeChat
		}
		return mgr.ResolveNamedConfig(ctx, req.ProjectID, domain.AgentHarness(req.Harness), mode, req.Config, req.Named)
	}
}

type reviewerAgentAuth struct {
	readiness ports.AgentReadinessProvider
}

func (r reviewerAgentAuth) AuthStatus(ctx context.Context, harness domain.ReviewerHarness) (ports.AgentAuthStatus, bool, error) {
	if r.readiness == nil {
		return "", false, nil
	}
	snapshot, err := r.readiness.EnsureAgentReadiness(ctx, string(harness), domain.AgentReadinessPurposeLaunch)
	if err != nil {
		return "", false, err
	}
	switch snapshot.Authentication.State {
	case domain.AgentAuthenticationAuthorized, domain.AgentAuthenticationNotApplicable:
		return ports.AgentAuthStatusAuthorized, true, nil
	case domain.AgentAuthenticationConfigured:
		return ports.AgentAuthStatusConfigured, true, nil
	case domain.AgentAuthenticationUnauthorized:
		return ports.AgentAuthStatusUnauthorized, true, nil
	default:
		return ports.AgentAuthStatusUnknown, true, nil
	}
}

// buildAgentResolver constructs the per-session agent resolver the Session
// Manager consumes (sessionmanager.Deps.Agents): a registry of the shipped
// adapters. It still validates AO_AGENT at startup for compatibility with the
// config surface, but worker/orchestrator spawns must provide a resolved
// harness before calling Agent.
func buildAgentResolver(defaultAgent string, log *slog.Logger) (ports.AgentResolver, error) {
	if defaultAgent == "" {
		defaultAgent = config.DefaultAgent
	}
	reg, err := buildAgentRegistry()
	if err != nil {
		return nil, err
	}
	resolver := agentRegistry{reg: reg}
	if _, ok := resolver.Agent(domain.AgentHarness(defaultAgent)); !ok {
		return nil, errors.Errorf("configured agent %q is not a registered adapter", defaultAgent)
	}
	ids := make([]string, 0)
	for _, mf := range reg.Manifests() {
		ids = append(ids, mf.ID)
	}
	log.Info("built per-session agent resolver", "default", defaultAgent, "registered", ids)
	return resolver, nil
}

// projectRepoResolver resolves a project's on-disk repo path from the projects
// table so gitworktree can materialise per-session worktrees off it. It replaces
// the empty StaticRepoResolver the daemon used before (which failed every
// lookup), turning a registered project into a spawnable one.
type projectRepoResolver struct{ store *sqlite.Store }

var _ gitworktree.RepoResolver = projectRepoResolver{}

func (r projectRepoResolver) RepoPath(projectID domain.ProjectID) (string, error) {
	rec, ok, err := r.store.GetProject(context.Background(), string(projectID))
	if err != nil {
		return "", errors.Errorf("look up project %q: %w", projectID, err)
	}
	if !ok {
		return "", errors.Errorf("no project registered with id %q — add one with `ao project add`: %w", projectID, sessionmanager.ErrProjectNotResolvable)
	}
	if !rec.ArchivedAt.IsZero() {
		return "", errors.Errorf("project %q is archived: %w", projectID, sessionmanager.ErrProjectNotResolvable)
	}
	if rec.Path == "" {
		return "", errors.Errorf("project %q has no repo path on record: %w", projectID, sessionmanager.ErrProjectNotResolvable)
	}
	return rec.Path, nil
}

// chatLauncher adapts the chat service to session_manager.ChatLauncher.
//
// The two packages define their own request/result types on purpose so neither
// depends on the other's; this is the one place that knows both, which keeps the
// translation in the wiring rather than in either domain.
type chatLauncher struct {
	svc                         *chatsvc.Service
	persistentHostReconcileDone <-chan struct{}
}

func (c chatLauncher) waitForPersistentHostReconcile(ctx context.Context) error {
	if c.persistentHostReconcileDone == nil {
		return nil
	}
	select {
	case <-c.persistentHostReconcileDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

var _ interface {
	HibernateChat(context.Context, domain.SessionID) (bool, error)
} = chatLauncher{}

var _ sessionmanager.ChatLauncher = chatLauncher{}

// Session Manager asserts these optional capabilities at runtime: a missing
// forward compiles but silently turns the feature off.
var _ sessionmanager.ChatVersionRefresher = chatLauncher{}
var _ sessionmanager.ChatUpdateHibernator = chatLauncher{}
var _ sessionmanager.ChatLaunchRestarter = chatLauncher{}
var _ sessionmanager.ChatUsageLimitMover = chatLauncher{}
var _ sessionmanager.ChatSettler = chatLauncher{}
var _ sessionmanager.ChatMover = chatLauncher{}
var _ sessionmanager.ChatSendHolder = chatLauncher{}
var _ interface {
	RunBackgroundTask(context.Context, domain.AgentHarness, ports.ChatStartConfig, string, ...ports.ChatContent) (string, error)
	ArmChatHandoff(context.Context, domain.SessionID, domain.SessionInterfaceTransitionPolicy) error
	PrepareChatHandoff(context.Context, domain.SessionID, domain.SessionInterfaceTransitionPolicy) error
	AbortChatHandoff(domain.SessionID)
} = chatLauncher{}

func (c chatLauncher) SupportsChat(harness domain.AgentHarness) bool {
	return c.svc.SupportsChat(harness)
}

func (c chatLauncher) PermissionModes(ctx context.Context, harness domain.AgentHarness) ([]ports.PermissionMode, error) {
	return c.svc.PermissionModes(ctx, harness)
}

func (c chatLauncher) PreflightChat(
	ctx context.Context,
	harness domain.AgentHarness,
	permissions ports.PermissionMode,
) error {
	return c.svc.PreflightChat(ctx, harness, permissions)
}

func (c chatLauncher) PreflightChatWithEnv(
	ctx context.Context,
	harness domain.AgentHarness,
	permissions ports.PermissionMode,
	env map[string]string,
) error {
	return c.svc.PreflightChatWithEnv(ctx, harness, permissions, env)
}

func (c chatLauncher) SupportsReviewChat(harness domain.AgentHarness) bool {
	return c.svc.SupportsChat(harness)
}

func (c chatLauncher) PreflightReviewChat(ctx context.Context, harness domain.AgentHarness, workspacePath string) error {
	return c.svc.PreflightReviewChat(ctx, harness, workspacePath)
}

func (c chatLauncher) StartReviewChat(ctx context.Context, cfg reviewcore.ReviewerChatStart) (string, error) {
	return c.startReviewChat(ctx, cfg, true)
}

func (c chatLauncher) RestoreReviewChat(ctx context.Context, cfg reviewcore.ReviewerChatStart) (string, error) {
	return c.startReviewChat(ctx, cfg, false)
}

func (c chatLauncher) startReviewChat(ctx context.Context, cfg reviewcore.ReviewerChatStart, sendPrompt bool) (string, error) {
	if err := c.waitForPersistentHostReconcile(ctx); err != nil {
		return "", err
	}
	owner := domain.ReviewConversationOwner(cfg.ReviewID)
	started, err := c.svc.StartChat(ctx, chatsvc.StartConfig{Owner: owner, SessionID: cfg.WorkerID, ProjectID: cfg.ProjectID, Kind: domain.KindWorker, Harness: cfg.Harness, DataDir: cfg.DataDir, WorkspacePath: cfg.WorkspacePath, Env: cfg.Env, Model: cfg.Model, Effort: cfg.Effort, Permissions: ports.PermissionModeAuto, SystemPrompt: cfg.SystemPrompt, ProviderConversationID: cfg.ProviderConversationID})
	if err != nil {
		return "", err
	}
	if !sendPrompt || strings.TrimSpace(cfg.Prompt) == "" {
		return started.ProviderConversationID, nil
	}
	if _, err := c.svc.SendForOwner(ctx, owner, ports.ChatUserMessage{Text: cfg.Prompt, Origin: domain.MessageOriginDaemon, ClientMessageID: reviewcore.BatchMessageID(cfg.BatchID)}); err != nil {
		_ = c.svc.StopForOwner(context.Background(), owner)
		return "", err
	}
	return started.ProviderConversationID, nil
}

func (c chatLauncher) SendReviewChat(ctx context.Context, reviewID, message, batchID string) error {
	_, err := c.svc.SendForOwner(ctx, domain.ReviewConversationOwner(reviewID), ports.ChatUserMessage{Text: message, Origin: domain.MessageOriginDaemon, ClientMessageID: reviewcore.BatchMessageID(batchID)})
	return err
}

func (c chatLauncher) ReviewChatAlive(reviewID string) bool {
	return c.svc.HasLiveControllerForOwner(domain.ReviewConversationOwner(reviewID))
}

func (c chatLauncher) InterruptReviewChat(ctx context.Context, reviewID string) error {
	err := c.svc.InterruptForOwner(ctx, domain.ReviewConversationOwner(reviewID))
	if errors.Is(err, chatsvc.ErrNoActiveTurn) || errors.Is(err, ports.ErrChatNoActiveTurn) {
		return nil
	}
	return err
}

func (c chatLauncher) StopReviewChat(ctx context.Context, reviewID string) error {
	return c.svc.StopForOwner(ctx, domain.ReviewConversationOwner(reviewID))
}

func (c chatLauncher) StartChat(ctx context.Context, cfg sessionmanager.ChatStart) (sessionmanager.ChatStarted, error) {
	if err := c.waitForPersistentHostReconcile(ctx); err != nil {
		return sessionmanager.ChatStarted{}, err
	}
	return c.svc.StartChat(ctx, cfg)
}

func (c chatLauncher) RunBackgroundTask(ctx context.Context, harness domain.AgentHarness, cfg ports.ChatStartConfig, prompt string, content ...ports.ChatContent) (string, error) {
	return c.svc.RunBackgroundTask(ctx, harness, cfg, prompt, content...)
}

func (c chatLauncher) StartChatTurn(ctx context.Context, id domain.SessionID, text string, sender ports.PromptSender) (string, error) {
	return c.svc.StartChatTurn(ctx, id, text, sender)
}

func (c chatLauncher) RelaySessionChatTurn(ctx context.Context, id domain.SessionID, text, clientMessageID string, options ports.MessageDeliveryOptions) (string, error) {
	return c.svc.RelaySessionChatTurn(ctx, id, text, clientMessageID, options)
}

func (c chatLauncher) RelaySessionChatTurnState(ctx context.Context, id domain.SessionID, text, clientMessageID string, options ports.MessageDeliveryOptions) (string, domain.TurnState, error) {
	return c.svc.RelaySessionChatTurnState(ctx, id, text, clientMessageID, options)
}

func (c chatLauncher) QueueChatPrompt(ctx context.Context, id domain.SessionID, text string, sender ports.PromptSender) (string, error) {
	turn, err := c.svc.QueueUserMessage(ctx, id, ports.ChatUserMessage{
		Text:               text,
		Content:            sender.Content,
		SenderSessionID:    string(sender.SessionID),
		SenderDisplayName:  sender.AutomationName,
		ClientMessageID:    string(sender.AutomationRunID),
		SpawnOpeningPrompt: true,
		AuthoredByUser:     sender.UserTask,
		// The opening prompt is the user's own task brief, whatever carries it.
		Origin: domain.MessageOriginHuman,
	})
	if err != nil {
		return "", err
	}
	return turn.ID, nil
}

func (c chatLauncher) DrainChatQueue(ctx context.Context, id domain.SessionID) error {
	return c.svc.DrainQueued(ctx, id)
}

func (c chatLauncher) OpenChats() []domain.SessionID {
	return c.svc.OpenChats()
}

func (c chatLauncher) ChatSettled(ctx context.Context, id domain.SessionID) (bool, error) {
	return c.svc.ChatSettled(ctx, id)
}

func (c chatLauncher) ChatMidTurn(ctx context.Context, id domain.SessionID) (bool, error) {
	return c.svc.ChatMidTurn(ctx, id)
}

func (c chatLauncher) HoldChatForMove(ctx context.Context, id domain.SessionID, stopTurn bool, keep func([]domain.SessionTransferMessage) error) error {
	err := c.svc.HoldChatForMove(ctx, id, stopTurn, keep)
	switch {
	case errors.Is(err, chatsvc.ErrTurnRunning), errors.Is(err, chatsvc.ErrControllerHandoff) && !stopTurn:
		return sessionmanager.ErrTransferAgentBusy
	case errors.Is(err, chatsvc.ErrControllerHandoff):
		return sessionmanager.ErrInterfaceTransitionInProgress
	}
	return err
}

func (c chatLauncher) HasChatMessage(ctx context.Context, id domain.SessionID, clientMessageID string) (bool, error) {
	return c.svc.HasChatMessage(ctx, id, clientMessageID)
}

func (c chatLauncher) NoteUnsentForMove(ctx context.Context, id domain.SessionID, key string, message domain.SessionTransferMessage) error {
	return c.svc.NoteUnsentForMove(ctx, id, key, message)
}

func (c chatLauncher) HasLiveChatController(id domain.SessionID) bool {
	return c.svc.HasLiveChatController(id)
}

func (c chatLauncher) HibernateChat(ctx context.Context, id domain.SessionID) (bool, error) {
	return c.svc.HibernateChat(ctx, id)
}

func (c chatLauncher) SwitchToInstalledRelease(ctx context.Context, id domain.SessionID, minIdle time.Duration) (bool, error) {
	return c.svc.SwitchToInstalledRelease(ctx, id, minIdle)
}

func (c chatLauncher) RestartForNewPrompt(ctx context.Context, id domain.SessionID) (bool, error) {
	return c.svc.RestartForNewPrompt(ctx, id)
}

func (c chatLauncher) HibernateChatForUpdate(ctx context.Context, id domain.SessionID) (bool, error) {
	return c.svc.HibernateChatForUpdate(ctx, id)
}

func (c chatLauncher) RestartForLaunchChange(ctx context.Context, id domain.SessionID) (bool, error) {
	return c.svc.RestartForLaunchChange(ctx, id)
}

func (c chatLauncher) HasChatView(id domain.SessionID) bool { return c.svc.HasChatView(id) }

func (c chatLauncher) HoldSends(id domain.SessionID) func() { return c.svc.HoldSends(id) }

func (c chatLauncher) SaveConversationModel(ctx context.Context, id domain.SessionID, model, effort string) error {
	return c.svc.SaveConversationModel(ctx, id, model, effort)
}

func (c chatLauncher) MoveUsageLimitedSession(ctx context.Context, id domain.SessionID) bool {
	return c.svc.MoveUsageLimitedSession(ctx, id)
}

// WaitForWake lets a version move hold its restart permit until the provider
// it stopped has started again; without it the manager skips the wait.
func (c chatLauncher) WaitForWake(ctx context.Context, id domain.SessionID) error {
	return c.svc.WaitForWake(ctx, id)
}

// The manager discovers these optional capabilities by type assertion, so a
// method the wrapper forgets to forward is lost silently.
var (
	_ sessionmanager.ChatWakeWaiter       = chatLauncher{}
	_ sessionmanager.ChatVersionRefresher = chatLauncher{}
	_ sessionmanager.ChatUpdateHibernator = chatLauncher{}
)

// ArmChatHandoff closes Chat intake and dispatch synchronously at transition
// acceptance. PrepareChatHandoff then settles interrupt work or waits for drain
// work before Session Manager stops the source. These methods intentionally live
// on the wiring adapter: Session Manager's handoff capability is optional, but
// wrapping the concrete Chat service must not erase it.
func (c chatLauncher) ArmChatHandoff(
	ctx context.Context,
	id domain.SessionID,
	policy domain.SessionInterfaceTransitionPolicy,
) error {
	return c.svc.ArmChatHandoff(ctx, id, policy)
}

// MarkAccountSwitch marks the turn an account move stopped, so the chat shows
// the switch instead of a failure.
func (c chatLauncher) MarkAccountSwitch(ctx context.Context, id domain.SessionID, accountID string) error {
	return c.svc.MarkAccountSwitch(ctx, id, accountID)
}

// QueueWaitsForResume reports whether queued messages wait behind a request a
// usage limit stopped.
func (c chatLauncher) QueueWaitsForResume(ctx context.Context, id domain.SessionID, since time.Time) (bool, error) {
	return c.svc.QueueWaitsForResume(ctx, id, since)
}

// UsageLimitedTurnID names the chat's latest request, when a usage limit stopped it.
func (c chatLauncher) UsageLimitedTurnID(ctx context.Context, id domain.SessionID) (string, error) {
	turn, err := c.svc.UsageLimitedTurn(ctx, id)
	return turn.ID, err
}

// ResumePending reports whether that request still waits to run again.
func (c chatLauncher) ResumePending(ctx context.Context, id domain.SessionID, turnID string) (bool, error) {
	return c.svc.ResumePending(ctx, id, turnID)
}

// ResumeUsageLimitedTurn runs that request again, on accountID and harness only.
func (c chatLauncher) ResumeUsageLimitedTurn(ctx context.Context, id domain.SessionID, turnID, accountID string, harness domain.AgentHarness) error {
	_, err := c.svc.ResumeUsageLimitedTurn(ctx, id, chatsvc.UsageLimitResume{TurnID: turnID, AccountID: accountID, Harness: harness})
	return accountChanged(err)
}

func accountChanged(err error) error {
	if errors.Is(err, chatsvc.ErrResumeMoved) {
		return errors.Join(err, ports.ErrAgentAccountChanged)
	}
	return err
}

// DrainChatQueueOnAccount is DrainChatQueue unless the session has left accountID.
func (c chatLauncher) DrainChatQueueOnAccount(ctx context.Context, id domain.SessionID, accountID string) error {
	return accountChanged(c.svc.DrainQueuedOnAccount(ctx, id, accountID))
}

// RecordInterfaceTransitionBoundary shows a degraded handoff's boundary notice
// in the Chat timeline without sending it to the agent.
func (c chatLauncher) RecordInterfaceTransitionBoundary(ctx context.Context, id domain.SessionID, transitionID, summary string) error {
	return c.svc.RecordInterfaceTransitionBoundary(ctx, id, transitionID, summary)
}

func (c chatLauncher) PrepareChatHandoff(
	ctx context.Context,
	id domain.SessionID,
	policy domain.SessionInterfaceTransitionPolicy,
) error {
	return c.svc.PrepareChatHandoff(ctx, id, policy)
}

func (c chatLauncher) AbortChatHandoff(id domain.SessionID) {
	c.svc.AbortChatHandoff(id)
}

// ExitChat stops the chat's agent and keeps its session.
func (c chatLauncher) ExitChat(ctx context.Context, id domain.SessionID) error {
	return c.svc.ExitChat(ctx, id)
}

func (c chatLauncher) StopChat(ctx context.Context, id domain.SessionID) error {
	return c.svc.StopChat(ctx, id)
}

// createdPRClaimer hands the pull requests an agent just opened to the session
// service, which claims them in the background. The chat service starts before
// the session service exists, so it holds this late-bound handle; a report that
// arrives before Bind is dropped, leaving the PR to branch attribution and the
// agent's own claim.
type createdPRClaimer struct {
	sessions atomic.Pointer[sessionsvc.Service]
}

func (c *createdPRClaimer) Bind(svc *sessionsvc.Service) { c.sessions.Store(svc) }

func (c *createdPRClaimer) ClaimCreatedPRs(id domain.SessionID, urls []string) {
	if svc := c.sessions.Load(); svc != nil {
		svc.ClaimCreatedPRs(id, urls)
	}
}

// reviewPRRefresher lets a review trigger fetch a worker's PR fresh from the
// provider through the session service's claim, which re-reads the PR and
// records it on the session. Claiming a PR the session already owns only
// refreshes its facts; another active session's PR is never taken over.
type reviewPRRefresher struct {
	sessions interface {
		ClaimPR(ctx context.Context, id domain.SessionID, ref string, opts sessionsvc.ClaimPROptions) (sessionsvc.ClaimPRResult, error)
		FindBranchPRs(ctx context.Context, id domain.SessionID) (sessionsvc.BranchPRs, error)
	}
}

func (r reviewPRRefresher) FindBranchPRs(ctx context.Context, workerID domain.SessionID) (reviewsvc.BranchPRs, error) {
	found, err := r.sessions.FindBranchPRs(ctx, workerID)
	return reviewsvc.BranchPRs{Own: found.Own, OtherAuthor: found.OtherAuthor}, err
}

func (r reviewPRRefresher) RefreshPR(ctx context.Context, workerID domain.SessionID, prURL string) error {
	_, err := r.sessions.ClaimPR(ctx, workerID, prURL, sessionsvc.ClaimPROptions{AllowTakeover: false})
	var owned ports.PRClaimedByActiveSessionError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &owned):
		return errors.Errorf("%w: %s belongs to active session %s", reviewcore.ErrPROwnedElsewhere, prURL, owned.Owner)
	case errors.Is(err, sessionsvc.ErrPRNotFound):
		return errors.Errorf("%w: pull request %s was not found on the provider", reviewcore.ErrNotFound, prURL)
	case errors.Is(err, sessionsvc.ErrPRNotOpen):
		return errors.Errorf("%w: pull request %s is not open", reviewcore.ErrInvalid, prURL)
	case errors.Is(err, sessionsvc.ErrInvalidPRRef), errors.Is(err, sessionsvc.ErrProjectMismatch):
		return errors.Errorf("%w: %s is not a pull request in this project's repository", reviewcore.ErrInvalid, prURL)
	case errors.Is(err, sessionsvc.ErrSCMUnavailable):
		return errors.Errorf("%w: Orchestrator could not fetch %s from the provider; try again shortly", reviewcore.ErrInvalid, prURL)
	default:
		return err
	}
}

// SetOrchestratorTurnEnded makes fn hear each orchestrator turn that ends, off the lifecycle lock.
func (s *lifecycleStack) SetOrchestratorTurnEnded(fn func(domain.SessionRecord)) {
	s.orchestratorTurnEnded.Store(&fn)
}

// workerTurnRecorder keeps each worker's latest turn for the V2 silent-stop check, and passes each
// orchestrator turn that ends on to wake outcomes, which end the wake it ran.
type workerTurnRecorder struct {
	store                 *sqlite.Store
	logger                *slog.Logger
	orchestratorTurnEnded *atomic.Pointer[func(domain.SessionRecord)]
}

func (r workerTurnRecorder) TurnStarted(rec domain.SessionRecord, at time.Time) {
	if rec.Kind != domain.KindWorker {
		return
	}
	if err := r.store.RecordWorkerTurnStarted(context.Background(), rec.ID, at); err != nil {
		r.logger.Warn("record worker turn start", "sessionID", rec.ID, "error", err)
	}
}

func (r workerTurnRecorder) TurnEnded(rec domain.SessionRecord, at time.Time) {
	if rec.Kind == domain.KindOrchestrator && r.orchestratorTurnEnded != nil {
		// Run apart: the recorder is called under the lifecycle lock and must not block.
		if fn := r.orchestratorTurnEnded.Load(); fn != nil {
			go (*fn)(rec)
		}
		return
	}
	if rec.Kind != domain.KindWorker {
		return
	}
	if err := r.store.RecordWorkerTurnEnded(context.Background(), rec.ID, at); err != nil {
		r.logger.Warn("record worker turn end", "sessionID", rec.ID, "error", err)
	}
}
