package session

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"golang.org/x/sync/singleflight"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/deliverytelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/ownership"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/reqid"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionfolder"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionfork"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

const maxDisplayNameLen = 100

// Store is the read-only persistence surface needed to assemble controller-facing session read models.
type Store interface {
	GetSessionCleanupFacts(ctx context.Context, id domain.SessionID) (domain.SessionCleanupRecord, bool, error)
	ListSessionCleanupFactsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.SessionCleanupRecord, error)
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	GetSessionByClientRequestID(ctx context.Context, id string) (domain.SessionRecord, bool, error)
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
	ListLiveSessions(ctx context.Context) ([]domain.SessionRecord, error)
	AddSessionArtifacts(ctx context.Context, id domain.SessionID, registrations []domain.SessionArtifactRegistration, registeredAt time.Time) ([]string, bool, error)
	ListSessionArtifactsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.SessionArtifactRecord, error)
	RemoveSessionArtifact(ctx context.Context, id domain.SessionID, path string) error
	MarkSessionArtifactSaved(ctx context.Context, id domain.SessionID, saved domain.SessionArtifactRegistration, savedAt time.Time) error
	RenameSession(ctx context.Context, id domain.SessionID, displayName string, updatedAt time.Time) (bool, error)
	RenameSessionIfDisplayName(ctx context.Context, id domain.SessionID, currentDisplayName, displayName string, updatedAt time.Time) (bool, error)
	SetSessionPreviewURL(ctx context.Context, id domain.SessionID, previewURL string, updatedAt time.Time) (bool, error)
	SetSessionTerminateOnPRMerge(ctx context.Context, id domain.SessionID, terminate bool, updatedAt time.Time) (bool, error)
	SetSessionOwner(ctx context.Context, id domain.SessionID, ownerID, ownerName string, updatedAt time.Time) (bool, error)
	SetSessionAutoInjectReview(ctx context.Context, id domain.SessionID, autoInject bool, updatedAt time.Time) (bool, error)
	SetSessionAutoInjectCI(ctx context.Context, id domain.SessionID, autoInject bool, updatedAt time.Time) (bool, error)
	SetSessionParent(ctx context.Context, id domain.SessionID, parent *domain.SessionID, updatedAt time.Time) (bool, error)
	SetSessionAutoFix(ctx context.Context, id domain.SessionID, switches domain.AutoFixSwitches, updatedAt time.Time) (bool, error)
	SetSessionPinned(ctx context.Context, id domain.SessionID, isPinned bool, pinnedAt *time.Time, updatedAt time.Time) (bool, error)
	SetSessionReviewerConfig(ctx context.Context, id domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig, updatedAt time.Time) (bool, error)
	SetSessionAutoReview(ctx context.Context, id domain.SessionID, enabled bool, updatedAt time.Time) (bool, error)
	GetDisplayPRFactsForSession(ctx context.Context, id domain.SessionID) (domain.PRFacts, bool, error)
	ListPRFactsForSession(ctx context.Context, id domain.SessionID) ([]domain.PRFacts, error)
	ListPRFactsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.PRFacts, error)
	ListPRStateTimes(ctx context.Context, state domain.PRState) (map[domain.SessionID]time.Time, error)
	ListCurrentHeadReviewRunsForSession(ctx context.Context, id domain.SessionID) ([]domain.CurrentHeadReviewRun, error)
	ListCurrentHeadReviewRunsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.CurrentHeadReviewRun, error)
	ListInterruptedSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]bool, error)
	ListReportClaims(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.ReportClaims, error)
	ListPRsBySession(ctx context.Context, sessionID domain.SessionID) ([]domain.PullRequest, error)
	ListReportedPRURLs(ctx context.Context, id domain.SessionID) ([]string, error)
	ListRepositoryRenames(ctx context.Context) ([]domain.RepositoryRename, error)
	ListSessionWorktrees(ctx context.Context, id domain.SessionID) ([]domain.SessionWorktreeRecord, error)
	ListChecks(ctx context.Context, prURL string) ([]domain.PullRequestCheck, error)
	ListPRReviews(ctx context.Context, prURL string) ([]domain.PullRequestReview, error)
	ListPRReviewThreads(ctx context.Context, prURL string) ([]domain.PullRequestReviewThread, error)
	ListPRComments(ctx context.Context, prURL string) ([]domain.PullRequestComment, error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListWorkspaceRepos(ctx context.Context, projectID string) ([]domain.WorkspaceRepoRecord, error)
}

// ListFilter captures API-facing session list query filters.
type ListFilter struct {
	ProjectID        domain.ProjectID
	Active           *bool
	OrchestratorOnly bool
	Fresh            bool
	// Kind keeps one kind of session. KindWorker matches every session that is
	// not an orchestrator, so rows written before kinds existed still list.
	Kind domain.SessionKind
	// Limit pages the list: at most Limit sessions, pinned first and then most
	// recently updated, resuming after Cursor. Zero lists every match in store
	// order, as before paging.
	Limit  int
	Cursor string
	// PRState keeps the sessions owning a pull request in that state, ordered
	// by when their newest such PR reached it rather than pinned-then-updated,
	// and has the page report how many sessions match. Empty keeps every
	// session.
	PRState domain.PRState
	// ParentSessionID keeps the sessions that session started.
	ParentSessionID domain.SessionID
}

// commander is the command-side surface Service delegates to: the
// *sessionmanager.Manager in production, a fake in tests.
type commander interface {
	Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error)
	RunBackgroundTask(ctx context.Context, id domain.SessionID, systemPrompt, prompt string) (string, error)
	RestoreWithSettings(ctx context.Context, id domain.SessionID, picks sessionmanager.RestoreSettings) (sessionmanager.RestoreResult, error)
	ResumeAgentWithMode(ctx context.Context, id domain.SessionID) (sessionmanager.RestoreResult, error)
	Kill(ctx context.Context, id domain.SessionID) (bool, error)
	RequestKill(ctx context.Context, id domain.SessionID) (sessionmanager.KillResult, error)
	RetireForReplacement(ctx context.Context, id domain.SessionID) error
	WaitForMessageDeliveryReady(ctx context.Context, id domain.SessionID) error
	Send(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment) error
	SendWithOptions(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) error
	Cleanup(ctx context.Context, project domain.ProjectID) (sessionmanager.CleanupResult, error)
	RollbackSpawn(ctx context.Context, id domain.SessionID) (deleted, killed bool, err error)
	StopUnrecordedAgent(ctx context.Context, id domain.SessionID) error
	StageAttachments(ctx context.Context, id domain.SessionID, attachments []ports.SpawnAttachment) ([]string, error)
	PrepareTaskWorkspace(context.Context, domain.ProjectRecord) (domain.TaskPreparationToken, error)
	CancelTaskPreparation(context.Context, domain.TaskPreparationToken) error
}

// interfaceTransitionCommander is an optional command capability. Keeping it
// separate avoids widening every focused session-service fake while production
// can expose the feature through the concrete Session Manager.
type interfaceTransitionCommander interface {
	InterfaceTransitionStatus(context.Context, domain.SessionID) (sessionmanager.InterfaceTransitionStatus, error)
	StartInterfaceTransition(context.Context, domain.SessionID, domain.SessionMode, domain.SessionInterfaceTransitionPolicy, domain.SessionInterfaceTransitionHistoryPolicy) (domain.SessionInterfaceTransition, error)
	CancelInterfaceTransition(context.Context, domain.SessionID) error
	AcknowledgeInterfaceTransitionNotice(context.Context, domain.SessionID, string) (domain.SessionInterfaceTransition, error)
}

// exitAgentCommander keeps the process-only lifecycle optional for focused
// service fakes while production delegates to Session Manager.
type exitAgentCommander interface {
	ExitAgent(context.Context, domain.SessionID) (domain.SessionRecord, error)
}

// taskPreparationRenewer keeps a held task preparation alive while the new
// chat page uses its worktree. Optional so focused service fakes need not
// implement it.
type taskPreparationRenewer interface {
	RenewTaskPreparation(domain.TaskPreparationToken)
}

// taskAgentStarter starts a prepared task's agent before its send. Optional so
// focused service fakes need not implement it.
type taskAgentStarter interface {
	StartTaskAgent(domain.TaskPreparationToken, ports.SpawnConfig)
	StopTaskAgent(domain.TaskPreparationToken)
}

// agentAccountCommander keeps account moves optional for focused service fakes.
type agentAccountCommander interface {
	StartAccountTransition(context.Context, domain.SessionID, string, domain.SessionInterfaceTransitionPolicy) (domain.SessionInterfaceTransition, error)
	StartAccountTransitionToResume(context.Context, domain.SessionID, string) (domain.SessionInterfaceTransition, error)
}

// RollbackOutcome reports what happened in a rollback: either the seed row was
// deleted, or the partially-spawned session was killed (runtime+workspace torn
// down, row marked terminated).
type RollbackOutcome struct {
	Deleted bool `json:"deleted"`
	Killed  bool `json:"killed"`
}

// CleanupOutcome reports what session cleanup reclaimed and what it preserved.
type CleanupOutcome struct {
	Cleaned     []domain.SessionID `json:"cleaned"`
	AlreadyGone []domain.SessionID `json:"alreadyGone"`
	Skipped     []CleanupSkipped   `json:"skipped"`
}

// CleanupSkipped is one terminal session whose workspace was preserved by
// cleanup (never force-deleted), with a stable code and the user-facing reason.
type CleanupSkipped struct {
	SessionID domain.SessionID       `json:"sessionId"`
	Code      domain.CleanupSkipCode `json:"code"`
	Reason    string                 `json:"reason"`
}

// RestoreModeView is the API-facing restore-mode enum.
type RestoreModeView string

const (
	// RestoreModeViewNative restores a session using the runtime's native resume behavior.
	RestoreModeViewNative RestoreModeView = "native"
	// RestoreModeViewSavedPrompt restores a session by replaying the saved prompt.
	RestoreModeViewSavedPrompt RestoreModeView = "saved_prompt"
	// RestoreModeViewFresh restores a session by starting from a fresh runtime state.
	RestoreModeViewFresh RestoreModeView = "fresh"
)

// RestoreOutcome reports the restored read model and how AO relaunched it.
type RestoreOutcome struct {
	Session domain.Session  `json:"session"`
	Mode    RestoreModeView `json:"restoreMode"`
}

// ResumeAgentOutcome reports the resumed read model and how AO relaunched it.
type ResumeAgentOutcome struct {
	Session domain.Session  `json:"session"`
	Mode    RestoreModeView `json:"resumeMode"`
}

// ExitAgentOutcome reports the still-live AO session after only its agent
// controller has exited.
type ExitAgentOutcome struct {
	Session domain.Session `json:"session"`
}

// InterfaceTransitionStatus describes whether this session can cross between
// its TUI and Chat controllers and includes the latest durable handoff attempt.
type InterfaceTransitionStatus struct {
	Supported  bool
	TargetMode domain.SessionMode
	ReasonCode string
	Reason     string
	Transition *domain.SessionInterfaceTransition
}

type scmProvider interface {
	ParseRepository(remote string) (ports.SCMRepo, bool)
	FetchPullRequests(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMObservation, error)
	FetchReviewThreads(ctx context.Context, ref ports.SCMPRRef) (ports.SCMReviewObservation, error)
}

// outputTypeReconciler recomputes and persists a session's durable OutputType
// column. Production wiring supplies *lifecycle.Manager; declaring the
// capability locally (rather than importing lifecycle) keeps this package
// from depending on the reducer that already depends on it transitively.
type outputTypeReconciler interface {
	ReconcileSessionOutputType(ctx context.Context, id domain.SessionID) error
}

// terminalTitleSource reads the titles terminal programs last set.
type terminalTitleSource interface {
	ListSessionTerminalTitles(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error)
}

// Service is the controller-facing session service. It delegates command-side
// session operations to the internal sessionmanager.Manager and owns read-model
// assembly, including user-facing display status derivation.
type Service struct {
	backgroundCI     func(context.Context) bool
	orchestratorMode func(context.Context) domain.OrchestratorMode
	// greetedInV2 holds the projects greeted since V2 was last turned on, so a move to V2 greets once.
	greetedInV2 sync.Map
	// greeting holds the projects whose first greeting, which covers a changed objective, is on its way.
	greeting sync.Map
	// objectiveReviewReady has the health loop tell a returning orchestrator of its changed objective.
	objectiveReviewReady atomic.Pointer[func()]
	// v2MarkMu keeps a move that ends and a page that opens from both writing the "V1 → V2" line.
	v2MarkMu sync.Mutex
	// firstFocusFollowed holds the projects whose first question is being followed until it is shown.
	firstFocusFollowed sync.Map
	// movedWork holds, for each project whose orchestrator took unfinished work to Chat, the move its note belongs to.
	movedWork sync.Map
	// resumingWork holds the projects whose new orchestrator is being handed its predecessor's unfinished request.
	resumingWork sync.Map
	// userResumes counts the user's resumes under way by session id: each greets once it succeeds.
	userResumes   map[domain.SessionID]int
	userResumesMu sync.Mutex
	// preferredAgent picks the agent for a project role that names none.
	preferredAgent func(context.Context) domain.AgentHarness
	// standaloneAgent is the Settings default agent for a session without a
	// project whose spawn names none; "" when unset.
	standaloneAgent func(context.Context) domain.AgentHarness
	// prMoved tells a live session that another session took its PR.
	prMoved           PRMovedNotifier
	usageLimits       UsageLimitAdvisor
	manager           commander
	followUps         followUpPlanner
	blockers          blockerRegistry
	terminalTitles    terminalTitleSource
	folders           *sessionfolder.Service
	remoteHandoffNote func(ctx context.Context, rec domain.SessionRecord, source string) (string, error)
	// hostMoves holds each session's last daemon-run move: domain.SessionID -> *hostMoveRun.
	hostMoves sync.Map
	// projectMoves holds each project's last move: domain.ProjectID -> *projectMoveRun.
	projectMoves  sync.Map
	projectIntake ProjectIntake
	// moveRequests holds each session's open ask from its agent to move: domain.SessionID -> MoveRequest.
	moveRequests        sync.Map
	cloudMoves          cloudMoves
	store               Store
	prClaimer           ports.PRClaimer
	scm                 scmProvider
	tracker             ports.Tracker
	clock               func() time.Time
	dataDir             string
	telemetry           ports.EventSink
	usageArchiveFlush   func(context.Context)
	milestones          ports.InstallMilestones
	firstSession        firstSessionClaims
	asyncSpawns         asyncSpawnAttempts
	autoSpawns          autoSpawnBreaker
	delivery            *deliverytelemetry.Recorder
	logger              *slog.Logger
	backgroundContext   context.Context
	agentReadiness      ports.AgentReadinessProvider
	runBackground       func(func())
	ownerLocks          sync.Map
	orchestratorLocksMu sync.Mutex
	// parentMu holds a parent link's ancestry check and its write together, so
	// two concurrent links cannot each pass the check and store a cycle.
	parentMu sync.Mutex
	// spawnFence is held shared by a spawn that names a parent, and exclusively
	// by archive settlement: settlement waits for those spawns to commit their
	// rows, so it sees every child, and one that arrives after finds its parent
	// archived and is refused.
	spawnFence         sync.RWMutex
	orchestratorLocks  map[domain.ProjectID]chan struct{}
	workspaceCache     *workspaceCache
	workspaceManifests *workspaceManifestIndex
	// commitSelections caches resolved commit selections. Their keys are
	// immutable SHAs, so entries never go stale.
	commitSelections *commitSelectionCache
	workspaceEditsMu sync.Mutex
	// workspaceGroup coalesces concurrent cache-miss compare/status lookups
	// for the same (session, root): "Expand All" on many files fires that
	// many GetWorkspaceFile calls at once, and without this each one would
	// independently spawn its own git subprocesses for identical work.
	workspaceGroup singleflight.Group
	manifestGroup  singleflight.Group
	// branchStateMu serializes branch-state reconciles and guards branchTips,
	// each session's last reconciled branch, remote, and base tips.
	branchStateMu sync.Mutex
	branchTips    map[domain.SessionID]string
	// branchRemotes caches each worktree's remote URLs for matching a PR to
	// its remote, keyed by the worktree's git dir. Guarded by branchStateMu.
	branchRemotes map[string]branchRemoteURLs
	// branchMissingBases holds, per session, a PR base snapshot whose commit
	// was not local at the last reconcile, so an idle pass rechecks it.
	// Guarded by branchStateMu.
	branchMissingBases map[domain.SessionID]string
	// branchUnknownMerges holds when a session's conflict merge last could not
	// decide, such as objects a partial clone has not fetched, so an idle pass
	// retries it. Guarded by branchStateMu.
	branchUnknownMerges map[domain.SessionID]time.Time
	// conflicts remembers the conflicting files of a PR's head against its base.
	conflicts conflictCache
	// createdPRClaims holds the session and URL of each created PR being
	// claimed in the background, so one PR reported twice is claimed once.
	createdPRClaims sync.Map
	// signalCapable reports whether a harness has a hook pipeline that can
	// deliver activity signals at all. Only capable harnesses are eligible for
	// the no_signal downgrade: a hook-less harness staying silent forever is
	// normal, not a broken pipeline. nil means "unknown": never downgrade.
	signalCapable         func(domain.AgentHarness) bool
	chatProviderPreserved func(domain.SessionID) bool
	// githubIdentity optionally resolves the operator's authenticated GitHub
	// account so the handle rides along with product telemetry. Nil disables it
	// and the emitter degrades to anonymous.
	githubIdentity              ports.ScopedIdentityResolver
	titleRefinementSlots        chan struct{}
	titleRefinementDelay        time.Duration
	titleRefinementQuietWindow  time.Duration
	titleRefinementMaxQuietWait time.Duration
	onTitleRefinementDelay      func()
	lastTaskSpawnAt             atomic.Int64
	titleRefinementMu           sync.Mutex
	titleRefinementCancels      map[domain.SessionID]context.CancelFunc
	// outputTypeReconciler lets ClaimPR persist the pr OutputType immediately
	// instead of waiting for the next artifact-output poll tick, so raising a
	// PR on a session that already produced artifacts flips its Kanban
	// placement with the same latency claiming a PR always had. Nil in
	// service tests that construct Service directly; ClaimPR degrades to
	// relying on the poller in that case.
	outputTypeReconciler outputTypeReconciler
	// artifactDeleter deletes a session's artifact files and version rows. Nil
	// makes DeleteArtifacts fail rather than delete outside the capture lock.
	artifactDeleter artifactDeleter
	// artifactTracker lists artifact files with their identity. Nil lists them
	// by path alone.
	artifactTracker artifactTracker
	shareLinks      *sessionartifacts.ShareLinks
	// runsOnComputerLogin reports whether a new session would launch on the
	// computer's own CLI login rather than a saved account. Nil means always.
	runsOnComputerLogin func(context.Context, domain.AgentHarness, string) bool
	// githubRepos lets ClaimPR accept a PR on the repository a github.com
	// origin was renamed or transferred to. Nil keeps exact origin matching.
	githubRepos ports.GitHubRepositoryResolver
	// moveNotes renders the handoff note of a session moved to AO Cloud.
	moveNotes MoveNoter
	// statusObserver sees every derived display status (session state
	// telemetry). Nil disables it.
	statusObserver func(domain.SessionRecord, domain.SessionStatus, time.Time)
}

// SetStatusObserver registers a callback for every derived display status.
func (s *Service) SetStatusObserver(observe func(domain.SessionRecord, domain.SessionStatus, time.Time)) {
	s.statusObserver = observe
}

// renewTaskPreparation extends a hidden preparation's expiry when its files
// are read or staged, which only the page holding it does.
func (s *Service) renewTaskPreparation(rec domain.SessionRecord) {
	if !rec.IsTaskPreparation {
		return
	}
	if renewer, ok := s.manager.(taskPreparationRenewer); ok {
		renewer.RenewTaskPreparation(domain.TaskPreparationToken(rec.ID))
	}
}

// SetGitHubRepositoryResolver late-binds the resolver ClaimPR uses to follow
// a github.com origin's rename or transfer.
func (s *Service) SetGitHubRepositoryResolver(r ports.GitHubRepositoryResolver) {
	s.githubRepos = r
}

// SetPreferredProjectAgent late-binds the ranked default agent that heals a
// project whose worker or orchestrator role names no agent before a session of
// that project starts. It returns "" when no agent can launch, and the role is
// then left empty.
func (s *Service) SetPreferredProjectAgent(pick func(context.Context) domain.AgentHarness) {
	s.preferredAgent = pick
}

// SetStandaloneDefaultAgent late-binds the Settings default agent for a
// session without a project whose spawn names none.
func (s *Service) SetStandaloneDefaultAgent(pick func(context.Context) domain.AgentHarness) {
	s.standaloneAgent = pick
}

// projectRoleAgentFiller fills a project's empty role agents atomically.
type projectRoleAgentFiller interface {
	FillProjectRoleAgents(ctx context.Context, id string, agent domain.AgentHarness) (domain.ProjectRecord, bool, error)
}

// fillMissingRoleAgents gives every empty role the ranked default before a
// project session starts. The transaction preserves concurrent settings edits
// and roles that already name an agent. Each ranked candidate is validated
// under the launch readiness policy before saving so stale cached readiness
// never persists a removed or signed-out agent.
func (s *Service) fillMissingRoleAgents(ctx context.Context, project domain.ProjectRecord) domain.ProjectRecord {
	if !project.Config.MissingRoleAgent() || s.preferredAgent == nil {
		return project
	}
	filler, ok := s.store.(projectRoleAgentFiller)
	if !ok {
		return project
	}
	agent := s.pickLaunchableProjectAgent(ctx)
	if agent == "" {
		return project
	}
	row, changed, err := filler.FillProjectRoleAgents(ctx, project.ID, agent)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("fill project role agents", "projectID", project.ID, "agent", agent, "error", err)
		}
		return project
	}
	if changed && s.logger != nil {
		s.logger.Info("filled missing project role agents", "projectID", project.ID, "agent", agent)
	}
	if row.ID == "" {
		return project
	}
	return row
}

// pickLaunchableProjectAgent validates the ranked candidate under the launch
// readiness policy before it can be saved to a project. When cached readiness
// went stale (for example, an agent was uninstalled or signed out), the launch
// check updates the coordinator's snapshot so the next iteration can rank any
// remaining launchable agent without persisting the broken one.
func (s *Service) pickLaunchableProjectAgent(ctx context.Context) domain.AgentHarness {
	var tried map[domain.AgentHarness]struct{}
	for {
		agent := s.preferredAgent(ctx)
		if agent == "" {
			return ""
		}
		if _, seen := tried[agent]; seen {
			return ""
		}
		ok, err := s.roleCandidateLaunchable(ctx, agent)
		if err != nil {
			if s.logger != nil {
				s.logger.Warn("validate preferred project agent", "agent", agent, "error", err)
			}
			if ctx.Err() != nil {
				return ""
			}
			if tried == nil {
				tried = make(map[domain.AgentHarness]struct{})
			}
			tried[agent] = struct{}{}
			continue
		}
		if !ok {
			if s.logger != nil {
				s.logger.Info("skipping unlaunchable preferred project agent", "agent", agent)
			}
			if tried == nil {
				tried = make(map[domain.AgentHarness]struct{})
			}
			tried[agent] = struct{}{}
			continue
		}
		return agent
	}
}

func (s *Service) roleCandidateLaunchable(ctx context.Context, agent domain.AgentHarness) (bool, error) {
	if s.agentReadiness == nil || agent == "" {
		return true, nil
	}
	readiness, err := s.agentReadiness.EnsureAgentReadiness(ctx, string(agent), domain.AgentReadinessPurposeLaunch)
	if err != nil {
		return false, err
	}
	if readiness.Installation.State == domain.AgentInstallationNotInstalled {
		return false, nil
	}
	if readiness.Authentication.State == domain.AgentAuthenticationUnauthorized &&
		(s.runsOnComputerLogin == nil || s.runsOnComputerLogin(ctx, agent, "")) {
		return false, nil
	}
	return true, nil
}

// refuseUnsupportedStartSettings refuses a starting Fast mode or auto-compaction
// the launching agent cannot take, rather than dropping it, so the caller is
// not left believing it took effect. The agent is the spawn's own or else the
// project's role agent, as the manager resolves it. A spawn that asks for a
// terminal ignores both settings, so it is not checked.
func refuseUnsupportedStartSettings(cfg ports.SpawnConfig, project domain.ProjectRecord) error {
	if cfg.RequestedMode == domain.SessionModeTUI {
		return nil
	}
	harness := cfg.Harness
	if harness == "" {
		harness = roleHarness(project, cfg.Kind)
	}
	if harness == "" {
		return nil
	}
	if problem := domain.AutoCompactWindowProblem(harness, cfg.AutoCompactWindow); problem != "" {
		return apierr.Invalid("AUTO_COMPACT_WINDOW_UNSUPPORTED", problem, nil)
	}
	if cfg.FastMode && !domain.CanUseFastMode(harness) {
		return apierr.Invalid("FAST_MODE_UNSUPPORTED", fmt.Sprintf("%s has no Fast mode", harness), nil)
	}
	return nil
}

func (s *Service) standsInFor(ctx context.Context, harness, saved domain.AgentHarness) bool {
	if s.agentReadiness == nil || harness == saved || !domain.SameAgent(harness, saved) {
		return false
	}
	saved = ports.SavedOpenCode(ctx, s.agentReadiness, saved)
	readiness, err := s.agentReadiness.EnsureAgentReadiness(ctx, string(saved), domain.AgentReadinessPurposeLaunch)
	return err == nil && readiness.ID == string(harness)
}

// roleHarness is the agent the project names for sessions of kind.
func roleHarness(project domain.ProjectRecord, kind domain.SessionKind) domain.AgentHarness {
	if kind == domain.KindOrchestrator {
		return project.Config.Orchestrator.Harness
	}
	return project.Config.Worker.Harness
}

// SetComputerLoginCheck late-binds the account check the launch gate needs: the
// computer's login state matters only to a session that will run on it.
func (s *Service) SetComputerLoginCheck(check func(ctx context.Context, harness domain.AgentHarness, accountID string) bool) {
	s.runsOnComputerLogin = check
}

// PRMovedNotifier is told when session to takes PR pr from live session from.
type PRMovedNotifier func(ctx context.Context, from, to domain.SessionID, pr domain.PullRequest)

// followUpPlanner reports what the PR follow-up sweep will next do about a PR.
type followUpPlanner interface {
	FollowUpPlan(prURL string) (domain.FollowUpPlan, bool)
}

// SetFollowUpPlanner wires the follow-up sweep's plans into the board's next
// step.
func (s *Service) SetFollowUpPlanner(p followUpPlanner) { s.followUps = p }

// blockerRegistry holds what sessions declared they wait on: open PRs and
// live sessions, in memory only.
type blockerRegistry interface {
	SetBlockers(ctx context.Context, id domain.SessionID, prs, sessions []string) ([]domain.PRBlockLink, error)
	DeclaredBlockers(id domain.SessionID) []domain.PRBlockLink
	DeclaredBlocking(id domain.SessionID, prURLs []string) []domain.PRBlockLink
}

// SetBlockerRegistry wires the declared blockers into the board's Waiting on
// and Blocks, and into SetBlockers.
func (s *Service) SetBlockerRegistry(r blockerRegistry) { s.blockers = r }

// ErrBlockersUnavailable marks a daemon without a blocker registry.
var ErrBlockersUnavailable = errors.New("session blockers are not available")

// SetBlockers replaces the open PRs (URLs, or "#N" in the repository of the
// session's own PR) and live sessions session id waits on; empty lists clear
// them. It returns the blockers as stored.
func (s *Service) SetBlockers(ctx context.Context, id domain.SessionID, prs, sessions []string) ([]domain.PRBlockLink, error) {
	if s.blockers == nil {
		return nil, ErrBlockersUnavailable
	}
	links, err := s.blockers.SetBlockers(ctx, id, prs, sessions)
	var invalid domain.InvalidBlockerError
	if errors.As(err, &invalid) {
		return nil, apierr.Invalid("BLOCKER_INVALID", invalid.Reason, nil)
	}
	if err != nil {
		return nil, toAPIError(err)
	}
	return links, nil
}

// SetPRMovedNotifier wires the notice sent to a session whose PR was claimed
// by another session.
func (s *Service) SetPRMovedNotifier(notify PRMovedNotifier) { s.prMoved = notify }

// SetChatProviderPreserver wires the live Chat lifetime observation after both
// services have been constructed. It performs no provider or filesystem probes.
func (s *Service) SetChatProviderPreserver(preserves func(domain.SessionID) bool) {
	s.chatProviderPreserved = preserves
}

// New wires a controller-facing session service over an internal session Manager.
func New(manager *sessionmanager.Manager, store Store) *Service {
	return NewWithDeps(Deps{Manager: manager, Store: store})
}

// Deps are optional collaborators for the session service. The default New
// path keeps existing tests and callers small; daemon wiring uses NewWithDeps
// to supply SCM observation for PR claiming.
type Deps struct {
	Manager   commander
	Store     Store
	PRClaimer ports.PRClaimer
	SCM       scmProvider
	Tracker   ports.Tracker
	Clock     func() time.Time
	DataDir   string
	Telemetry ports.EventSink
	// Milestones durably records the install's first spawned session, so
	// ao.sessions.spawned carries first_for_install. Left nil, it is omitted.
	Milestones ports.InstallMilestones
	// Delivery emits ao.sessions.ended on kill and ao.pr.opened on claim. Left
	// nil, neither is reported from this service.
	Delivery *deliverytelemetry.Recorder
	Logger   *slog.Logger
	// AgentReadiness coordinates advisory native harness checks before launch.
	AgentReadiness ports.AgentReadinessProvider
	// BackgroundContext owns best-effort work that must survive an HTTP request
	// returning but stop with the daemon. It defaults to context.Background for
	// focused service tests and non-daemon callers.
	BackgroundContext context.Context
	// SignalCapable gates the no_signal status downgrade per harness; daemon
	// wiring passes activitydispatch.SupportsHarness. Left nil, no session is
	// ever downgraded to no_signal.
	SignalCapable func(domain.AgentHarness) bool
	// GithubIdentity resolves the operator's authenticated GitHub account so the
	// handle rides along with product telemetry.
	GithubIdentity ports.ScopedIdentityResolver
	// OutputTypeReconciler persists the durable OutputType column; daemon
	// wiring passes the shared *lifecycle.Manager. Left nil, ClaimPR still
	// succeeds but the pr OutputType only lands on the next artifact-output
	// poll tick.
	OutputTypeReconciler outputTypeReconciler
	// ArtifactDeleter deletes a session's artifacts; daemon wiring passes the
	// shared *artifactversions.Capturer so a delete cannot race a capture.
	ArtifactDeleter artifactDeleter
	// ArtifactTracker follows renamed artifact files; daemon wiring passes the
	// same Capturer. Left nil, files are listed by path with no identity.
	ArtifactTracker artifactTracker
	ShareLinks      *sessionartifacts.ShareLinks
}

// NewWithDeps wires a session service with optional PR-claim dependencies.
func NewWithDeps(d Deps) *Service {
	backgroundContext := d.BackgroundContext
	if backgroundContext == nil {
		backgroundContext = context.Background()
	}
	s := &Service{manager: d.Manager, store: d.Store, prClaimer: d.PRClaimer, scm: d.SCM, tracker: d.Tracker, clock: d.Clock, dataDir: d.DataDir, signalCapable: d.SignalCapable, telemetry: d.Telemetry, milestones: d.Milestones, delivery: d.Delivery, logger: d.Logger, backgroundContext: backgroundContext, agentReadiness: d.AgentReadiness, githubIdentity: d.GithubIdentity, titleRefinementSlots: make(chan struct{}, delegatedTaskTitleConcurrency), titleRefinementDelay: defaultDelegatedTaskTitleDelay, titleRefinementQuietWindow: defaultDelegatedTaskTitleQuietWindow, titleRefinementMaxQuietWait: defaultDelegatedTaskTitleMaxQuietWait, titleRefinementCancels: map[domain.SessionID]context.CancelFunc{}, outputTypeReconciler: d.OutputTypeReconciler, artifactDeleter: d.ArtifactDeleter, artifactTracker: d.ArtifactTracker, shareLinks: d.ShareLinks}
	s.terminalTitles, _ = d.Store.(terminalTitleSource)
	if folders, ok := d.Store.(sessionfolder.Store); ok {
		s.folders = sessionfolder.New(folders)
	}
	if s.prClaimer == nil {
		if w, ok := d.Store.(ports.PRClaimer); ok {
			s.prClaimer = w
		}
	}
	if s.clock == nil {
		s.clock = time.Now
	}
	if setter, ok := d.Manager.(provisionObserverSetter); ok {
		setter.SetProvisionObserver(s.observeProvision)
	}
	s.workspaceCache = newWorkspaceCache(workspaceCacheTTL, s.clock)
	s.workspaceManifests = newWorkspaceManifestIndex()
	s.workspaceManifests.now = s.clock
	s.commitSelections = newCommitSelectionCache(commitSelectionCacheSize)
	return s
}

// SetUsageArchiveFlush sends pending session summaries after a user archive.
func (s *Service) SetUsageArchiveFlush(flush func(context.Context)) {
	s.usageArchiveFlush = flush
}

// Spawn creates a session and returns the API-facing read model plus
// ephemeral prompt size measurements.
func (s *Service) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	if rec, found, err := s.replayClientRequest(ctx, cfg.ClientRequestID, cfg.ClientRequestHash); err != nil {
		return domain.Session{}, 0, 0, err
	} else if found {
		sess, err := s.toSession(ctx, rec)
		return sess, 0, 0, err
	}
	if cfg.Kind == domain.KindSubagent {
		parent, found, err := s.store.GetSession(ctx, cfg.ParentSessionID)
		if err != nil {
			return domain.Session{}, 0, 0, err
		}
		if !found {
			return domain.Session{}, 0, 0, apierr.Invalid("SUBAGENT_PARENT_REQUIRED", "A subagent is started from a running session", nil)
		}
		// A token's grant was checked against the project it named.
		if cfg.ProjectID != "" && cfg.ProjectID != parent.ProjectID {
			return domain.Session{}, 0, 0, apierr.Invalid("SUBAGENT_PROJECT_MISMATCH", "The session it is for is in another project", nil)
		}
		cfg.ProjectID, cfg.Async = parent.ProjectID, true
		if cfg.Harness == "" {
			cfg.Harness = parent.Harness
		}
	}
	if strings.TrimSpace(cfg.Folder) != "" {
		if err := s.placeInFolder(ctx, &cfg); err != nil {
			return domain.Session{}, 0, 0, err
		}
	}
	if cfg.ClientRequestID != "" && cfg.Kind != domain.KindWorker && cfg.Kind != domain.KindSubagent {
		return domain.Session{}, 0, 0, apierr.Invalid("CLIENT_REQUEST_WORKER_REQUIRED", "clientRequestId is supported for worker sessions only", nil)
	}
	if cfg.ParentSessionID != "" {
		s.spawnFence.RLock()
		defer s.spawnFence.RUnlock()
		parent, found, err := s.store.GetSession(ctx, cfg.ParentSessionID)
		if err != nil {
			return domain.Session{}, 0, 0, errors.Errorf("load parent session %s: %w", cfg.ParentSessionID, err)
		}
		// An archived session starts nothing: its agent is gone, and an archive
		// that settled the sessions it started must not gain a live one after.
		// An orchestrator's workers in its own project have no parent.
		if found && parent.IsTerminated && parent.Kind != domain.KindOrchestrator {
			return domain.Session{}, 0, 0, apierr.Conflict("PARENT_SESSION_ARCHIVED", "The session asking to start this one is archived, so it cannot start sessions", map[string]any{"parentSessionId": cfg.ParentSessionID})
		}
	}
	if cfg.ProjectID == "" && cfg.Kind != domain.KindWorker && cfg.Kind != domain.KindSubagent {
		return domain.Session{}, 0, 0, apierr.Invalid("STANDALONE_WORKER_REQUIRED", "Standalone sessions must be workers", nil)
	}
	if cfg.Kind == domain.KindOrchestrator {
		cfg.Async = true
		lock := s.orchestratorLock(cfg.ProjectID)
		select {
		case lock <- struct{}{}:
			defer func() { <-lock }()
		case <-ctx.Done():
			return domain.Session{}, 0, 0, toSpawnAPIError(ctx.Err())
		}

		existing, err := s.activeOrchestrators(ctx, cfg.ProjectID)
		if err != nil {
			return domain.Session{}, 0, 0, err
		}
		if len(existing) > 0 {
			if cfg.AutomationRunID != nil {
				for _, candidate := range existing {
					if candidate.AutomationRunID != nil && *candidate.AutomationRunID == *cfg.AutomationRunID {
						return candidate, 0, 0, nil
					}
				}
				return domain.Session{}, 0, 0, apierr.Conflict(
					"ORCHESTRATOR_ALREADY_ACTIVE",
					"Another orchestrator is already active for this project",
					nil,
				)
			}
			return newestSession(existing), 0, 0, nil
		}
	}
	if cfg.Admit != nil {
		if err := cfg.Admit(ctx); err != nil {
			return domain.Session{}, 0, 0, err
		}
	}
	return s.spawnUnlessAutoPaused(ctx, cfg, func(spawnCtx context.Context) (domain.Session, int, int, error) { return s.spawn(spawnCtx, cfg) })
}

// placeInFolder resolves cfg.Folder in the list that will show the worker: its orchestrator's project when an
// orchestrator starts it, else its own project or the standalone sessions.
func (s *Service) placeInFolder(ctx context.Context, cfg *ports.SpawnConfig) error {
	if cfg.Kind != domain.KindWorker {
		return apierr.Invalid("SESSION_FOLDER_WORKERS_ONLY", "Only worker sessions go in folders.", nil)
	}
	if s.folders == nil {
		return apierr.Invalid("SESSION_FOLDERS_UNAVAILABLE", "Folders are not available here.", nil)
	}
	list := cmp.Or(cfg.ProjectID, domain.StandaloneLinkProject)
	parentID, err := s.recordedParent(ctx, cfg.ParentSessionID)
	if err != nil {
		return err
	}
	cfg.ParentSessionID = parentID
	if parentID != "" {
		parent, found, err := s.store.GetSession(ctx, parentID)
		if err != nil {
			return err
		}
		if found && parent.Kind == domain.KindOrchestrator && parent.ProjectID != "" {
			list = parent.ProjectID
		}
	}
	if grant := access.CallerFrom(ctx).Grant; grant != nil {
		action, ok := access.ActionByID("session-folder.create")
		if !ok {
			return errors.Errorf("session-folder.create is not in the access catalog")
		}
		if refusal := grant.Check(action, string(list), true); refusal != nil {
			return apierr.Forbidden("GRANT_REFUSED", refusal.Message)
		}
	}
	folder, err := s.folders.Placement(ctx, list, cfg.Folder)
	if err != nil {
		return err
	}
	cfg.FileIn = &folder
	return nil
}

// recordedParent is the parent the manager will record: the calling session
// when it acts for a V2 orchestrator, as in Manager.Spawn, else the named one.
func (s *Service) recordedParent(ctx context.Context, named domain.SessionID) (domain.SessionID, error) {
	from := domain.SessionID(caller.From(ctx))
	if from == "" || from == named || s.orchestratorMode == nil || s.orchestratorMode(ctx) != domain.OrchestratorModeV2 {
		return named, nil
	}
	seen := map[domain.SessionID]bool{}
	for id := from; !seen[id]; {
		seen[id] = true
		rec, ok, err := s.store.GetSession(ctx, id)
		if err != nil || !ok {
			return named, err
		}
		if rec.Kind == domain.KindSubagent && rec.ParentSessionID != "" {
			id = rec.ParentSessionID
			continue
		}
		if rec.Kind == domain.KindOrchestrator {
			return from, nil
		}
		break
	}
	return named, nil
}

// harnessDefaultedKey marks a start whose request named no harness, so its
// failure reports the agent the daemon picked as defaulted.
type harnessDefaultedKey struct{}

func (s *Service) spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	var project domain.ProjectRecord
	var err error
	savedAgent := cfg.Harness == "" || cfg.AutomationRunID != nil
	if cfg.Harness == "" {
		ctx = context.WithValue(ctx, harnessDefaultedKey{}, true)
	}
	if cfg.ProjectID != "" {
		project, err = s.requireProject(ctx, cfg.ProjectID)
		if err != nil {
			return domain.Session{}, 0, 0, err
		}
		needsHarness := cfg.Harness == "" && roleHarness(project, cfg.Kind) == ""
		project = s.fillMissingRoleAgents(ctx, project)
		if needsHarness {
			// A daemon-selected agent goes through the same launch checks as
			// an explicit one.
			cfg.Harness = roleHarness(project, cfg.Kind)
		}
	} else {
		if cfg.IssueID != "" || strings.TrimSpace(cfg.Branch) != "" {
			return domain.Session{}, 0, 0, apierr.Invalid("STANDALONE_PROJECT_FEATURE_UNSUPPORTED", "Standalone sessions do not support issues or branches", nil)
		}
		// A session without a project takes the Settings default agent when
		// its spawn names none.
		if cfg.Harness == "" && s.standaloneAgent != nil {
			cfg.Harness = s.standaloneAgent(ctx)
		}
		if cfg.Harness == "" {
			return domain.Session{}, 0, 0, apierr.Invalid("HARNESS_REQUIRED", "harness is required for a standalone session", nil)
		}
	}
	if err := refuseUnsupportedStartSettings(cfg, project); err != nil {
		return domain.Session{}, 0, 0, err
	}
	if role := roleHarness(project, cfg.Kind); cfg.Harness == "" && domain.OtherOpenCode(role) != "" {
		cfg.Harness = role
	}
	if savedAgent {
		cfg.Harness = ports.SavedOpenCode(ctx, s.agentReadiness, cfg.Harness)
	}
	if s.agentReadiness != nil && cfg.Harness != "" {
		readiness, err := s.agentReadiness.EnsureAgentReadiness(ctx, string(cfg.Harness), domain.AgentReadinessPurposeLaunch)
		if err != nil {
			return domain.Session{}, 0, 0, err
		}
		if readiness.Installation.State == domain.AgentInstallationNotInstalled {
			return domain.Session{}, 0, 0, apierr.Invalid("AGENT_BINARY_NOT_FOUND", "The selected agent harness is not installed", map[string]any{"agentId": cfg.Harness})
		}
		if installed := domain.AgentHarness(readiness.ID); domain.SameAgent(cfg.Harness, installed) {
			if cfg.Fork != nil && cfg.Fork.Handoff == nil && cfg.Harness != installed {
				return domain.Session{}, 0, 0, &sessionfork.Refusal{Code: "FORK_NEEDS_RESUME", Message: "Resume this session to fork it."}
			}
			cfg.Harness = installed
		}
		cfg.StandsInForRole = s.standsInFor(ctx, cfg.Harness, roleHarness(project, cfg.Kind))
		if cfg.Harness == domain.HarnessCodex &&
			readiness.Authentication.State == domain.AgentAuthenticationUnauthorized &&
			readiness.Authentication.Freshness == domain.AgentReadinessFresh &&
			(s.runsOnComputerLogin == nil || s.runsOnComputerLogin(ctx, cfg.Harness, cfg.AgentAccountID)) {
			return domain.Session{}, 0, 0, apierr.Conflict("CODEX_ACCOUNT_AUTH_UNVERIFIED", "Add or sign in to a Codex account in Settings before starting a Codex session", nil)
		}
	}
	cfg = s.withIssueContext(ctx, cfg, project)
	rec, promptBytes, systemPromptBytes, err := s.spawnWithTelemetry(ctx, cfg, project)
	if err != nil {
		s.invalidateAgentReadinessAfterLaunchFailure(cfg.Harness, err)
		apiErr := markTypedModelRefusal(ctx, cfg, withSpawnClassification(toSpawnAPIError(err), err))
		s.recordSpawnOutcome(ctx, cfg, domain.SessionRecord{}, actionStatusForError(err), apiErr)
		return domain.Session{}, 0, 0, apiErr
	}
	s.recordSpawnOutcome(ctx, cfg, rec, domain.ActivityStatusCompleted, nil)
	if project.ID == "" && cfg.Kind == domain.KindWorker && !cfg.DisplayNameExplicit && !rec.DisplayNameExplicit &&
		(s.titleRefinementSlots != nil || s.runBackground != nil) &&
		(strings.TrimSpace(cfg.Prompt) != "" || len(cfg.Attachments) > 0) {
		s.refineSessionTitleInBackground(rec.ID, rec.DisplayName, DelegateTaskInput{
			Brief:       cfg.Prompt,
			Attachments: cfg.Attachments,
		})
	}
	sess, err := s.toSession(ctx, rec)
	if err != nil {
		return domain.Session{}, 0, 0, err
	}
	return sess, promptBytes, systemPromptBytes, nil
}

// spawnWithTelemetry is the only path from the service into manager.Spawn, so
// every created session emits ao.sessions.spawned or ao.sessions.spawn_failed
// exactly once. Client-request replays return before reaching it.
func (s *Service) spawnWithTelemetry(ctx context.Context, cfg ports.SpawnConfig, project domain.ProjectRecord) (domain.SessionRecord, int, int, error) {
	s.noteTaskSpawnActivity()
	// CLI and orchestrator workers use this same naming policy as desktop tasks.
	if !cfg.NameFromPrompt && cfg.Kind == domain.KindWorker && project.ID != "" &&
		project.Kind.WithDefault() != domain.ProjectKindScratch && strings.TrimSpace(cfg.Branch) == "" &&
		(strings.TrimSpace(cfg.Prompt) != "" || len(cfg.Attachments) > 0) {
		cfg.NameFromPrompt = true
		cfg.KeepDisplayName = cfg.DisplayName != ""
	}
	start := s.monoNow()
	// The manager records step timings and the launch it chose here; the
	// outcome event reads them, from the background for an async Chat start.
	ctx, _ = sessionmanager.WithSpawnTrace(ctx)
	// The first-run chat's own agent never takes the install's first-session
	// claim: the person's first session of their own keeps it.
	exempt := !claimsFirstSession(cfg.RequestedOutput)
	firstSession := false
	if !exempt {
		var err error
		firstSession, err = s.isFirstSession(ctx)
		if err != nil {
			return domain.SessionRecord{}, 0, 0, errors.Errorf("count sessions: %w", err)
		}
		// Registered before Spawn writes its seed row, so a concurrent spawn that
		// sees that row cannot take this spawn's first_for_install claim.
		s.firstSession.begin(firstSession)
	}
	createdBy := s.spawnCreatedBy(ctx, cfg)
	// The first controller start reads it before recordCreatedBy below stores it.
	cfg.CreatedBy = createdBy
	// An asynchronous Chat start answers before it is usable; the provision
	// observer then owns the outcome (spawn_outcome.go) and reads these facts.
	acc := &spawnAcceptance{start: start, createdBy: createdBy, firstEligible: firstSession, firstExempt: exempt, project: project, autoSpawn: autoSpawnAttemptFrom(ctx)}
	rec, promptBytes, systemPromptBytes, err := s.manager.Spawn(context.WithValue(ctx, spawnAcceptanceKey{}, acc), cfg)
	err = sessionmanager.ClassifySpawnError(ctx, sessionmanager.RelabelSpawnTimeout(err, ctx))
	answeredMs := s.monoNow().Sub(start).Milliseconds()
	if err != nil {
		if acc.deferred {
			abandoned := s.abandonAsyncSpawn(acc)
			// Releases the outcome of a background start that already settled.
			acc.answer(answeredMs)
			if !abandoned {
				return domain.SessionRecord{}, 0, 0, err
			}
		}
		s.finishFirstSession(exempt, firstSession, false)
		elapsed := answeredMs
		s.emitSpawnFailed(spawnFailure{kind: cfg.Kind, harness: cfg.Harness, projectID: cfg.ProjectID, mode: cfg.RequestedMode, facts: s.spawnFactsFromRequest(ctx, createdBy, false)}, err, elapsed, elapsed)
		return domain.SessionRecord{}, 0, 0, err
	}
	s.recordCreatedBy(ctx, rec.ID, createdBy)
	if acc.deferred {
		acc.answer(answeredMs)
		return rec, promptBytes, systemPromptBytes, nil
	}
	// Claimed even when telemetry is off: the marker describes the install.
	firstForInstall, firstKnown := s.finishFirstSession(exempt, firstSession, true)
	elapsed := answeredMs
	facts := s.spawnFactsFromRequest(ctx, createdBy, true)
	s.emitSpawned(rec, elapsed, elapsed, firstForInstall, firstKnown, facts)
	if firstSession {
		s.emitFirstSessionSpawned(rec, project, facts.requestID)
	}
	return rec, promptBytes, systemPromptBytes, nil
}

func (s *Service) invalidateAgentReadinessAfterLaunchFailure(harness domain.AgentHarness, err error) {
	if s.agentReadiness == nil || harness == "" {
		return
	}
	id := string(harness)
	invalidated := false
	if errors.Is(err, ports.ErrAgentBinaryNotFound) {
		s.agentReadiness.InvalidateAgentInstallation(id)
		invalidated = true
	}
	if errors.Is(err, ports.ErrChatAuthRequired) {
		s.agentReadiness.InvalidateAgentAuthentication(id)
		invalidated = true
	}
	if invalidated {
		s.agentReadiness.RecheckAgent(id)
	}
}

// requireProject verifies the project is registered before any spawn write
// touches the session store, so an unknown projectId surfaces as a typed 404
// rather than an opaque 500 with an orphan terminated row left behind.
func (s *Service) requireProject(ctx context.Context, id domain.ProjectID) (domain.ProjectRecord, error) {
	if id == "" {
		return domain.ProjectRecord{}, apierr.Invalid("PROJECT_ID_REQUIRED", "projectId is required", nil)
	}
	if s.store == nil {
		return domain.ProjectRecord{ID: string(id)}, nil
	}
	rec, ok, err := s.store.GetProject(ctx, string(id))
	if err != nil {
		return domain.ProjectRecord{}, errors.Errorf("get project %s: %w", id, err)
	}
	if !ok {
		return domain.ProjectRecord{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project. Register it with `ao project add`")
	}
	return rec, nil
}

// claimsFirstSession reports whether a session with this requested output
// can be the install's first: a routine worker or a stored session of the
// removed onboarding chat is not, so it neither takes nor blocks the claim.
func claimsFirstSession(output domain.RequestedOutput) bool {
	return output != domain.RequestedOutputRoutine && output != domain.RequestedOutputLegacyOnboarding
}

// finishFirstSession is firstSession.finish for a spawn that takes part in the
// claim; an exempt one reports nothing and never claims the durable marker.
func (s *Service) finishFirstSession(exempt, eligible, succeeded bool) (first, known bool) {
	if exempt {
		return false, false
	}
	return s.firstSession.finish(s.milestones, eligible, succeeded)
}

type firstSessionExistenceChecker interface {
	HasClaimingSession(ctx context.Context) (bool, error)
}

func (s *Service) isFirstSession(ctx context.Context) (bool, error) {
	if s.store == nil {
		return false, nil
	}
	if checker, ok := s.store.(firstSessionExistenceChecker); ok {
		hasPrior, err := checker.HasClaimingSession(ctx)
		if err != nil {
			return false, err
		}
		return !hasPrior, nil
	}
	rows, err := s.store.ListAllSessions(ctx)
	if err != nil {
		return false, err
	}
	for _, row := range rows {
		if !row.IsTaskPreparation && claimsFirstSession(row.RequestedOutput) {
			return false, nil
		}
	}
	return true, nil
}

// firstSessionClaims decides first_for_install on ao.sessions.spawned. The
// prior-session check runs before Spawn, which persists a seed row before
// provisioning, so a spawn that saw an empty install (eligible) can still be
// provisioning when a later spawn that saw its row (ineligible) finishes.
// While any eligible spawn is in flight, an ineligible one reports false
// without claiming the durable marker; the eligible spawn owns the claim. With
// none in flight, an ineligible spawn claims the marker so an install upgraded
// from a build without markers never reports a later session as its first.
type firstSessionClaims struct {
	mu               sync.Mutex
	eligibleInFlight int
}

func (c *firstSessionClaims) begin(eligible bool) {
	if !eligible {
		return
	}
	c.mu.Lock()
	c.eligibleInFlight++
	c.mu.Unlock()
}

// finish ends a spawn begun with begin. known is false when the flag should be
// omitted: the spawn failed, there is no marker store, or it was unreadable.
func (c *firstSessionClaims) finish(m ports.InstallMilestones, eligible, succeeded bool) (first, known bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if eligible {
		c.eligibleInFlight--
	}
	if !succeeded || m == nil {
		return false, false
	}
	if !eligible && c.eligibleInFlight > 0 {
		return false, true
	}
	return ports.FirstForInstall(m, "session_spawned", eligible)
}

// emitSpawned reports a session that became usable. durationMs keeps its
// original meaning, the time until the spawn request was answered (negative
// omits it); spawnDurationMs runs from acceptance to the usable harness.
func (s *Service) emitSpawned(rec domain.SessionRecord, durationMs, spawnDurationMs int64, firstForInstall, firstKnown bool, facts spawnFacts) {
	if s.telemetry == nil {
		return
	}
	projectID := rec.ProjectID
	sessionID := rec.ID
	payload := map[string]any{
		"kind":              telemetrymeta.SessionKind(rec.Kind, rec.ProjectID),
		"harness":           string(rec.Harness),
		"spawn_duration_ms": nonNegativeMs(spawnDurationMs),
	}
	if durationMs >= 0 {
		payload["duration_ms"] = durationMs
	}
	if facts.createdBy.Valid() {
		payload["created_by"] = string(facts.createdBy)
	}
	// Only the known kinds are sent: an imported session's stored value is not checked.
	if rec.RequestedOutput != "" && rec.RequestedOutput.Valid() {
		payload["requested_output"] = string(rec.RequestedOutput)
	}
	// Absent for spawns that no client request started (schedules, intake).
	if facts.surface != "" {
		payload["surface"] = string(facts.surface)
	}
	if firstKnown {
		payload["first_for_install"] = firstForInstall
	}
	if facts.githubActor != "" {
		payload["github_actor"] = facts.githubActor
	}
	addSpawnLaunchProps(payload, facts.trace.Facts(), rec.Mode)
	s.telemetry.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.sessions.spawned",
		Source:     "session_service",
		OccurredAt: s.now(),
		Level:      ports.TelemetryLevelInfo,
		ProjectID:  &projectID,
		SessionID:  &sessionID,
		RequestID:  facts.requestID,
		Payload:    payload,
	})
}

// githubActor returns the operator's GitHub login when the authenticated
// account resolves to a human, and ("", false) for every failure mode (resolver
// unset, no token, GET /user failure, offline, org or bot account, empty login)
// so the event stays anonymous. Host is left empty because GitHub identity is
// not host-scoped.
func (s *Service) githubActor(ctx context.Context) (string, bool) {
	if s.githubIdentity == nil {
		return "", false
	}
	identity, err := s.githubIdentity.AuthenticatedIdentityForProvider(ctx, "github", "")
	if err != nil || !identity.Human || identity.Login == "" {
		return "", false
	}
	return identity.Login, true
}

// emitFirstSessionSpawned is deprecated: it fires whenever the sessions table is
// empty, so it repeats after a user clears their sessions. Use
// ao.sessions.spawned with first_for_install=true. Kept for dashboard continuity.
func (s *Service) emitFirstSessionSpawned(rec domain.SessionRecord, project domain.ProjectRecord, requestID string) {
	if s.telemetry == nil {
		return
	}
	projectID := rec.ProjectID
	sessionID := rec.ID
	payload := map[string]any{
		"kind":    telemetrymeta.SessionKind(rec.Kind, rec.ProjectID),
		"harness": string(rec.Harness),
	}
	if !project.RegisteredAt.IsZero() {
		payload["since_first_project_ms"] = s.now().Sub(project.RegisteredAt).Milliseconds()
	}
	s.telemetry.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.sessions.first_spawned",
		Source:     "session_service",
		OccurredAt: s.now(),
		Level:      ports.TelemetryLevelInfo,
		ProjectID:  &projectID,
		SessionID:  &sessionID,
		RequestID:  requestID,
		Payload:    payload,
	})
}

// spawnFailure names the attempt a spawn_failed describes.
type spawnFailure struct {
	kind      domain.SessionKind
	harness   domain.AgentHarness
	projectID domain.ProjectID
	// mode is the requested mode, used when the start failed before the
	// manager chose one.
	mode  domain.SessionMode
	facts spawnFacts
}

// emitSpawnFailed reports one failed start attempt. durationMs keeps its
// original meaning (negative omits it); spawnDurationMs runs from acceptance
// to the failure, measured on the same boundary as a success.
func (s *Service) emitSpawnFailed(f spawnFailure, err error, durationMs, spawnDurationMs int64) {
	if s.telemetry == nil {
		return
	}
	projectID := f.projectID
	apiErr := toSpawnAPIError(err)
	errorKind, errorCode := telemetrymeta.ErrorKindAndCode(apiErr)
	trace := f.facts.trace.Facts()
	harness, defaulted := f.harness, f.facts.harnessDefaulted
	if harness == "" && trace.Harness != "" {
		harness, defaulted = trace.Harness, true
	}
	payload := map[string]any{
		"component":         "session_service",
		"operation":         "spawn_session",
		"kind":              telemetrymeta.SessionKind(f.kind, f.projectID),
		"harness":           string(harness),
		"harness_defaulted": defaulted,
		"spawn_duration_ms": nonNegativeMs(spawnDurationMs),
		"error_kind":        errorKind,
		"fingerprint":       telemetrymeta.Fingerprint("session_service", "spawn_session", string(f.kind), string(harness), errorKind, errorCode),
	}
	if durationMs >= 0 {
		payload["duration_ms"] = durationMs
	}
	if errorCode != "" {
		payload["error_code"] = errorCode
	}
	if f.facts.createdBy.Valid() {
		payload["created_by"] = string(f.facts.createdBy)
	}
	if f.facts.surface != "" {
		payload["surface"] = string(f.facts.surface)
	}
	addSpawnLaunchProps(payload, trace, f.mode)
	payload["failed_step"], payload["cause"] = sessionmanager.ClassifySpawnFailure(err, trace)
	// A start cancelled on purpose (the client left, the session was killed
	// mid-start, the daemon shut down) is not a launch failure: it reports
	// separately so it cannot inflate a harness's failure rate.
	name, level := "ao.sessions.spawn_failed", ports.TelemetryLevelError
	if errorCode == "SPAWN_CANCELLED" {
		name, level = "ao.sessions.spawn_cancelled", ports.TelemetryLevelInfo
	}
	s.telemetry.Emit(context.Background(), ports.TelemetryEvent{
		Name:       name,
		Source:     "session_service",
		OccurredAt: s.now(),
		Level:      level,
		ProjectID:  &projectID,
		RequestID:  f.facts.requestID,
		Payload:    payload,
	})
}

// captureRelaunchError sends a relaunch failure through the daemon's gated,
// privacy-safe Sentry boundary.
var captureRelaunchError = func(ctx context.Context, err error, tags map[string]string, fingerprint string) {
	sentryobs.CaptureError(ctx, err, tags, fingerprint, telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
}

// emitRelaunchFailed records a failed agent relaunch. These answer 409
// AGENT_RESUME_FAILED rather than 500, so neither ao.http.5xx nor the request
// logger's Sentry capture sees them any more. PostHog gets the operation, step
// and the root error's Go type (never its text, which can carry paths and env);
// Sentry receives only fixed diagnostics after scrubbing the raw error.
func (s *Service) emitRelaunchFailed(ctx context.Context, operation string, id domain.SessionID, err, mapped error) {
	var relaunchErr *sessionmanager.RelaunchError
	var apiErr *apierr.Error
	// A canceled context means the client left mid-relaunch; there is no failure to count.
	if errors.Is(err, context.Canceled) || !errors.As(err, &relaunchErr) ||
		!errors.As(mapped, &apiErr) || apiErr.Code != "AGENT_RESUME_FAILED" {
		return
	}
	cause := relaunchErr.Err
	for next := errors.Unwrap(cause); next != nil; next = errors.Unwrap(cause) {
		cause = next
	}
	fingerprint := telemetrymeta.Fingerprint("session_service", operation, relaunchErr.Step)
	payload := map[string]any{
		"component":   "session_service",
		"operation":   operation,
		"step":        relaunchErr.Step,
		"cause_type":  fmt.Sprintf("%T", cause),
		"error_code":  "AGENT_RESUME_FAILED",
		"fingerprint": fingerprint,
	}
	var projectID *domain.ProjectID
	if rec, ok, getErr := s.store.GetSession(ctx, id); getErr == nil && ok {
		payload["harness"] = string(rec.Harness)
		payload["kind"] = telemetrymeta.SessionKind(rec.Kind, rec.ProjectID)
		projectID = &rec.ProjectID
	}
	tags := map[string]string{"area": "agent"}
	for key, value := range payload {
		tags[key] = fmt.Sprint(value)
	}
	captureRelaunchError(ctx, err, tags, fingerprint)
	if s.telemetry == nil {
		return
	}
	s.telemetry.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.session.relaunch_failed",
		Source:     "session_service",
		OccurredAt: s.now(),
		Level:      ports.TelemetryLevelError,
		ProjectID:  projectID,
		RequestID:  reqid.FromContext(ctx),
		Payload:    payload,
	})
}

// SpawnOrchestrator spawns an orchestrator session for a project. When clean is
// true it first tears down any active orchestrator(s) for that project so the new
// one is the only live coordinator. When clean is false it is idempotent: if an
// active orchestrator already exists it is returned as-is, and with none, the
// most recently ended one is restored with its conversation when it can be. A business rule that
// belongs here, not in the HTTP controller.
func (s *Service) SpawnOrchestrator(
	ctx context.Context,
	projectID domain.ProjectID,
	clean bool,
	requestedMode domain.SessionMode,
	approval domain.PermissionMode,
) (domain.Session, error) {
	project, err := s.requireProject(ctx, projectID)
	if err != nil {
		return domain.Session{}, err
	}
	// A start runs the project's Setup and a clean replacement first runs
	// the retired orchestrator's Cleanup, both possibly longer than one REST
	// request; the lock may also wait for another replacement. The request's
	// budget covers them from here. The bounded context is not passed on:
	// the spawn extends the budget again, from its own start, and a deadline
	// set here would cap it.
	budget := s.setupBudget(ctx, project)
	if clean {
		budget += sessionmanager.ReplacementCleanupBudget(project)
	}
	_, cancelBudget := ports.ExtendSpawnRequestBudget(ctx, budget)
	defer cancelBudget()
	unlock := s.lockOrchestratorProject(projectID)
	defer unlock()
	if !clean {
		// The orchestrator keeps its conversation: an ended one comes back
		// before a new one starts. A clean start asks for a new one.
		existing, err := s.activeOrchestrators(ctx, projectID)
		if err != nil {
			return domain.Session{}, err
		}
		if len(existing) == 0 {
			if restored, ok := s.restoreEndedOrchestrator(ctx, project, requestedMode, false); ok {
				return restored, nil
			}
		}
	}
	return s.spawnOrchestratorLocked(ctx, projectID, project, clean, requestedMode, approval, "")
}

// spawnOrchestratorLocked is SpawnOrchestrator for a caller that already
// holds the project's orchestrator lock and extended the request budget.
func (s *Service) spawnOrchestratorLocked(
	ctx context.Context,
	projectID domain.ProjectID,
	project domain.ProjectRecord,
	clean bool,
	requestedMode domain.SessionMode,
	approval domain.PermissionMode,
	// harness overrides the saved orchestrator agent; empty uses the saved one.
	harness domain.AgentHarness,
) (domain.Session, error) {
	mode := requestedMode
	if clean {
		existing, err := s.activeOrchestrators(ctx, projectID)
		if err != nil {
			return domain.Session{}, err
		}
		if len(existing) > 1 {
			// Each retirement runs its own Cleanup.
			_, cancelRetireBudget := ports.ExtendSpawnRequestBudget(ctx,
				s.setupBudget(ctx, project)+time.Duration(len(existing))*sessionmanager.ReplacementCleanupBudget(project))
			defer cancelRetireBudget()
		}
		if len(existing) > 0 && mode == "" {
			// Clean replacement preserves the controller contract of the
			// orchestrator being replaced only when the caller did not make an
			// explicit choice. The global default still must not silently flip an
			// existing project's coordinator, but an explicit replacement mode is
			// authoritative.
			mode = newestSession(existing).Mode
		}
		retireCtx := context.WithoutCancel(ctx)
		for _, orch := range existing {
			before, live := s.liveSessionBeforeEnd(retireCtx, orch.ID)
			_ = s.sendRetireNotice(retireCtx, orch.ID)
			retireErr := s.manager.RetireForReplacement(ports.WithStopReport(retireCtx), orch.ID)
			// A failed cleanup can follow a successful terminal transition.
			s.recordKillOutcome(retireCtx, before, live, retireErr)
			if retireErr != nil {
				return domain.Session{}, toAPIError(retireErr)
			}
		}
	} else {
		existing, err := s.activeOrchestrators(ctx, projectID)
		if err != nil {
			return domain.Session{}, err
		}
		if len(existing) > 0 {
			return newestSession(existing), nil
		}
	}
	// The first orchestrator of a project made in the New orchestrator pop-up opens its chat itself.
	greet := !clean && s.wantsOrchestratorGreeting(ctx, projectID, project)
	sess, _, _, err := s.spawn(ctx, ports.SpawnConfig{
		ProjectID:     projectID,
		Kind:          domain.KindOrchestrator,
		Harness:       harness,
		Async:         true,
		RequestedMode: mode,
		AgentConfig: ports.AgentConfig{
			Permissions: approval,
		},
	})
	if err != nil {
		return domain.Session{}, err
	}
	if err := s.verifyOrchestratorReplacement(project, sess); err != nil {
		return domain.Session{}, err
	}
	// Only a new orchestrator's first chat is greeted here; a clean start or a
	// replacement chat already has its objective in the prompt.
	if greet {
		s.greetOrchestrator(ctx, project, sess, true)
	}
	return sess, nil
}

// setupBudget is sessionmanager.SetupBudget with the project's repos read
// from the store.
func (s *Service) setupBudget(ctx context.Context, project domain.ProjectRecord) time.Duration {
	var repos []domain.WorkspaceRepoRecord
	if project.Kind.WithDefault() == domain.ProjectKindWorkspace {
		repos, _ = s.store.ListWorkspaceRepos(ctx, project.ID)
	}
	return sessionmanager.SetupBudget(project, repos)
}

func (s *Service) activeOrchestrators(ctx context.Context, projectID domain.ProjectID) ([]domain.Session, error) {
	active := true
	return s.List(ctx, ListFilter{ProjectID: projectID, Active: &active, OrchestratorOnly: true})
}

const orchestratorRetireNotice = "AO is replacing this project orchestrator. Stop coordinating new work now; a fresh orchestrator will take over in a new workspace."

func (s *Service) sendRetireNotice(ctx context.Context, id domain.SessionID) error {
	if err := s.manager.Send(ctx, id, orchestratorRetireNotice, nil); err != nil {
		return errors.Errorf("send retire notice to %s: %w", id, err)
	}
	return nil
}

func (s *Service) verifyOrchestratorReplacement(project domain.ProjectRecord, sess domain.Session) error {
	if sess.IsTerminated {
		return orchestratorReplacementUnverified("new session %s is terminated", sess.ID)
	}
	if sess.Kind != domain.KindOrchestrator {
		return orchestratorReplacementUnverified("new session %s has kind %q", sess.ID, sess.Kind)
	}
	if expected := project.Config.Orchestrator.Harness; expected != "" && !domain.SameAgent(sess.Harness, expected) {
		return orchestratorReplacementUnverified("new session %s uses harness %q, want %q", sess.ID, sess.Harness, expected)
	}
	expectedBranch := sessionmanager.DefaultOrchestratorBranch(serviceSessionPrefix(project), s.dataDir)
	legacyBranch := sessionmanager.LegacyOrchestratorBranch(serviceSessionPrefix(project), s.dataDir)
	if branch := sess.Metadata.Branch; branch != "" && !isOrchestratorBranch(branch, expectedBranch) && !isOrchestratorBranch(branch, legacyBranch) {
		return orchestratorReplacementUnverified("new session %s uses branch %q, want %q", sess.ID, branch, expectedBranch)
	}
	return nil
}

// orchestratorReplacementUnverified carries a code so a failed check is not
// reported as a bare INTERNAL_ERROR, which telemetry cannot tell apart.
func orchestratorReplacementUnverified(format string, args ...any) error {
	return apierr.Internal("ORCHESTRATOR_REPLACEMENT_UNVERIFIED",
		"orchestrator replacement verification failed: "+fmt.Sprintf(format, args...))
}

// isOrchestratorBranch accepts the canonical branch and the <branch>-N branch
// the spawn moves to when another worktree has the canonical one checked out.
func isOrchestratorBranch(branch, expected string) bool {
	if branch == expected {
		return true
	}
	n, ok := strings.CutPrefix(branch, expected+"-")
	if !ok || n == "" {
		return false
	}
	_, err := strconv.Atoi(n)
	return err == nil
}

func serviceSessionPrefix(project domain.ProjectRecord) string {
	if p := strings.TrimSpace(project.Config.SessionPrefix); p != "" {
		return p
	}
	id := project.ID
	if len(id) <= 12 {
		return id
	}
	return id[:12]
}

func newestSession(sessions []domain.Session) domain.Session {
	newest := sessions[0]
	for _, sess := range sessions[1:] {
		if sessionNewer(sess.SessionRecord, newest.SessionRecord) {
			newest = sess
		}
	}
	return newest
}

func sessionNewer(a, b domain.SessionRecord) bool {
	if !a.CreatedAt.Equal(b.CreatedAt) {
		return a.CreatedAt.After(b.CreatedAt)
	}
	if !a.UpdatedAt.Equal(b.UpdatedAt) {
		return a.UpdatedAt.After(b.UpdatedAt)
	}
	return string(a.ID) > string(b.ID)
}

func (s *Service) lockOrchestratorProject(projectID domain.ProjectID) func() {
	lock := s.orchestratorLock(projectID)
	lock <- struct{}{}
	return func() { <-lock }
}

// orchestratorLock is held by sending to it and released by receiving, so a
// wait for it can end with a context.
func (s *Service) orchestratorLock(projectID domain.ProjectID) chan struct{} {
	s.orchestratorLocksMu.Lock()
	defer s.orchestratorLocksMu.Unlock()
	if s.orchestratorLocks == nil {
		s.orchestratorLocks = make(map[domain.ProjectID]chan struct{})
	}
	lock := s.orchestratorLocks[projectID]
	if lock == nil {
		lock = make(chan struct{}, 1)
		s.orchestratorLocks[projectID] = lock
	}
	return lock
}

// RestoreSettings are the model and effort a restore relaunches on.
type RestoreSettings = sessionmanager.RestoreSettings

// Restore relaunches a terminated session and returns the API-facing read model.
func (s *Service) Restore(ctx context.Context, id domain.SessionID) (RestoreOutcome, error) {
	return s.RestoreWithSettings(ctx, id, RestoreSettings{})
}

// RestoreWithSettings restores a terminated session on picks, a model and
// effort in place of the saved ones; empty picks keep them.
func (s *Service) RestoreWithSettings(ctx context.Context, id domain.SessionID, picks RestoreSettings) (RestoreOutcome, error) {
	res, err := s.manager.RestoreWithSettings(ctx, id, picks)
	if err != nil {
		apiErr := s.relaunchAPIError(ctx, id, err, true)
		s.emitRelaunchFailed(ctx, "restore_session", id, err, apiErr)
		s.recordRestored(ctx, id, domain.SessionRecord{}, actionStatusForError(err), apiErr)
		return RestoreOutcome{}, apiErr
	}
	session, err := s.toSession(ctx, res.Session)
	if err != nil {
		return RestoreOutcome{}, err
	}
	s.recordRestored(ctx, id, res.Session, domain.ActivityStatusCompleted, nil)
	s.greetReturningOrchestrator(ctx, session)
	return RestoreOutcome{Session: session, Mode: restoreModeView(res.Mode)}, nil
}

// ExitAgent stops only the agent controller while preserving the AO session,
// worktree, terminal identity, and provider-native conversation.
func (s *Service) ExitAgent(ctx context.Context, id domain.SessionID) (ExitAgentOutcome, error) {
	manager, ok := s.manager.(exitAgentCommander)
	if !ok {
		return ExitAgentOutcome{}, apierr.Conflict(
			"AGENT_EXIT_UNSUPPORTED", "This build cannot exit an agent independently", nil)
	}
	rec, err := manager.ExitAgent(ctx, id)
	if err != nil {
		return ExitAgentOutcome{}, toAPIError(err)
	}
	session, err := s.toSession(ctx, rec)
	if err != nil {
		return ExitAgentOutcome{}, err
	}
	return ExitAgentOutcome{Session: session}, nil
}

// ResumeAgent relaunches an exited agent without restoring a terminated
// session or recreating its workspace. It is the user's resume: an
// orchestrator coming back this way tells the user what it does.
func (s *Service) ResumeAgent(ctx context.Context, id domain.SessionID) (ResumeAgentOutcome, error) {
	s.countUserResume(id, 1)
	defer s.countUserResume(id, -1)
	out, err := s.ResumeAgentQuietly(ctx, id)
	if err == nil {
		s.greetReturningOrchestrator(ctx, out.Session)
	}
	return out, err
}

// ResumeAgentQuietly is ResumeAgent for Orchestrator's own resumes, such as
// after a host move or to deliver a notice, which add no turn of their own.
func (s *Service) ResumeAgentQuietly(ctx context.Context, id domain.SessionID) (ResumeAgentOutcome, error) {
	res, err := s.manager.ResumeAgentWithMode(ctx, id)
	if err != nil {
		// Known conditions (open elsewhere, resume in progress, terminated) keep
		// their codes; any other failure of a pending import is logged in full
		// and reported by importResumeAPIError. The record is read even after
		// the request's budget ran out, so a timeout is still recognized.
		var known *apierr.Error
		if !errors.As(mapSessionError(err), &known) {
			if rec, ok, readErr := s.store.GetSession(context.WithoutCancel(ctx), id); readErr == nil && ok && rec.NeedsImportResume() {
				if s.logger != nil {
					s.logger.Warn("resume imported session", "session", id, "err", err)
				}
				apiErr := importResumeAPIError(err)
				s.emitRelaunchFailed(ctx, "resume_agent", id, err, apiErr)
				return ResumeAgentOutcome{}, apiErr
			}
		}
		apiErr := s.relaunchAPIError(ctx, id, err, false)
		s.emitRelaunchFailed(ctx, "resume_agent", id, err, apiErr)
		return ResumeAgentOutcome{}, apiErr
	}
	session, err := s.toSession(ctx, res.Session)
	if err != nil {
		return ResumeAgentOutcome{}, err
	}
	return ResumeAgentOutcome{Session: session, Mode: restoreModeView(res.Mode)}, nil
}

// importResumeAPIError reports a pending import's failure without its raw
// text: a reason written for the user (or a failed Setup step, as a native
// spawn shows it) is a conflict the user can act on, a timeout asks for a
// retry, and anything else is a server fault with a fixed message.
func importResumeAPIError(err error) *apierr.Error {
	if message, ok := sessionmanager.ImportFailureNotice(err); ok {
		return apierr.Conflict("SESSION_IMPORT_RESUME_FAILED", message, nil)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return apierr.Unavailable("SESSION_IMPORT_RESUME_TIMEOUT", "Preparing this imported chat took too long. Try again.")
	}
	return apierr.Internal("SESSION_IMPORT_RESUME_FAILED", sessionmanager.ImportFailureFallback)
}

// StartAccountTransition moves the session's agent to another provider account
// through the durable controller handoff. stopTurn cancels a turn in progress;
// otherwise the move waits for it to finish. resume keeps queued messages behind
// the usage-limited request the caller resumes after the move.
func (s *Service) StartAccountTransition(ctx context.Context, id domain.SessionID, accountID string, stopTurn, resume bool) (domain.SessionInterfaceTransition, error) {
	manager, ok := s.manager.(agentAccountCommander)
	if !ok {
		return domain.SessionInterfaceTransition{}, apierr.Conflict(
			"AGENT_ACCOUNT_UNSUPPORTED", "This build cannot move a session to another account", nil)
	}
	if resume {
		transition, err := manager.StartAccountTransitionToResume(ctx, id, accountID)
		return transition, toAPIError(err)
	}
	policy := domain.SessionInterfaceTransitionDrain
	if stopTurn {
		policy = domain.SessionInterfaceTransitionInterrupt
	}
	transition, err := manager.StartAccountTransition(ctx, id, accountID, policy)
	return transition, toAPIError(err)
}

// InterfaceTransitionStatus returns capability and progress without launching
// a provider process or mutating the session.
func (s *Service) InterfaceTransitionStatus(ctx context.Context, id domain.SessionID) (InterfaceTransitionStatus, error) {
	manager, ok := s.manager.(interfaceTransitionCommander)
	if !ok {
		return InterfaceTransitionStatus{}, apierr.Conflict(
			"INTERFACE_HANDOFF_UNSUPPORTED", "This build cannot switch session interfaces", nil)
	}
	status, err := manager.InterfaceTransitionStatus(ctx, id)
	if err != nil {
		return InterfaceTransitionStatus{}, toAPIError(err)
	}
	return InterfaceTransitionStatus{
		Supported: status.Supported, TargetMode: status.TargetMode,
		ReasonCode: status.ReasonCode, Reason: status.Reason,
		Transition: status.Transition,
	}, nil
}

// StartInterfaceTransition begins a durable, asynchronous controller handoff.
func (s *Service) StartInterfaceTransition(
	ctx context.Context,
	id domain.SessionID,
	target domain.SessionMode,
	policy domain.SessionInterfaceTransitionPolicy,
	historyPolicy domain.SessionInterfaceTransitionHistoryPolicy,
) (domain.SessionInterfaceTransition, error) {
	if !target.Valid() {
		return domain.SessionInterfaceTransition{}, apierr.Invalid(
			"INVALID_SESSION_MODE", "Target mode must be chat or tui", nil)
	}
	if !policy.Valid() {
		return domain.SessionInterfaceTransition{}, apierr.Invalid(
			"INVALID_TRANSITION_POLICY", "Policy must be drain or interrupt", nil)
	}
	if !historyPolicy.Valid() {
		return domain.SessionInterfaceTransition{}, apierr.Invalid(
			"INVALID_TRANSITION_HISTORY_POLICY", "History policy must be strict or provider_history", nil)
	}
	manager, ok := s.manager.(interfaceTransitionCommander)
	if !ok {
		return domain.SessionInterfaceTransition{}, apierr.Conflict(
			"INTERFACE_HANDOFF_UNSUPPORTED", "This build cannot switch session interfaces", nil)
	}
	transition, err := manager.StartInterfaceTransition(ctx, id, target, policy, historyPolicy)
	return transition, toAPIError(err)
}

// CancelInterfaceTransition cancels a handoff while its source controller is
// still safe to reopen.
func (s *Service) CancelInterfaceTransition(ctx context.Context, id domain.SessionID) error {
	manager, ok := s.manager.(interfaceTransitionCommander)
	if !ok {
		return apierr.Conflict(
			"INTERFACE_HANDOFF_UNSUPPORTED", "This build cannot switch session interfaces", nil)
	}
	return toAPIError(manager.CancelInterfaceTransition(ctx, id))
}

// AcknowledgeInterfaceTransitionNotice durably dismisses one terminal failure
// or recovery notice while retaining the transition record for diagnostics.
func (s *Service) AcknowledgeInterfaceTransitionNotice(
	ctx context.Context,
	id domain.SessionID,
	transitionID string,
) (domain.SessionInterfaceTransition, error) {
	manager, ok := s.manager.(interfaceTransitionCommander)
	if !ok {
		return domain.SessionInterfaceTransition{}, apierr.Conflict(
			"INTERFACE_HANDOFF_UNSUPPORTED", "This build cannot switch session interfaces", nil)
	}
	transition, err := manager.AcknowledgeInterfaceTransitionNotice(ctx, id, transitionID)
	return transition, toAPIError(err)
}

func restoreModeView(mode sessionmanager.RestoreMode) RestoreModeView {
	switch mode {
	case sessionmanager.RestoreModeNative:
		return RestoreModeViewNative
	case sessionmanager.RestoreModeSavedPrompt:
		return RestoreModeViewSavedPrompt
	case sessionmanager.RestoreModeFresh:
		return RestoreModeViewFresh
	default:
		return RestoreModeView(mode)
	}
}

// Kill delegates terminal intent and teardown to the internal manager.
func (s *Service) Kill(ctx context.Context, id domain.SessionID) (bool, error) {
	s.cancelTitleRefinement(id)
	before, live := s.liveSessionBeforeEnd(ctx, id)
	freed, err := s.manager.Kill(ports.WithStopReport(ctx), id)
	s.recordKillOutcome(ctx, before, live, err)
	if err != nil {
		apiErr := toAPIError(err)
		s.recordTerminated(ctx, id, actionStatusForError(err), apiErr)
		return freed, apiErr
	}
	s.recordTerminated(ctx, id, domain.ActivityStatusCompleted, nil)
	if s.usageArchiveFlush != nil {
		s.usageArchiveFlush(ctx)
	}
	return freed, nil
}

// RequestKill acknowledges terminal intent without waiting for cleanup scripts.
func (s *Service) RequestKill(ctx context.Context, id domain.SessionID) (sessionmanager.KillResult, error) {
	s.cancelTitleRefinement(id)
	before, live := s.liveSessionBeforeEnd(ctx, id)
	result, err := s.manager.RequestKill(ports.WithStopReport(ctx), id)
	// Terminal intent is acknowledged even while cleanup still runs: the
	// session has ended for the user, also when a later step then failed.
	s.recordKillOutcome(ctx, before, live, err)
	if err != nil {
		apiErr := toAPIError(err)
		s.recordTerminated(ctx, id, actionStatusForError(err), apiErr)
		return result, apiErr
	}
	// RequestKill can acknowledge terminal intent while cleanup still runs.
	// A later cleanup failure must not leave a completed action in chat.
	if !result.CleanupPending {
		s.recordTerminated(ctx, id, domain.ActivityStatusCompleted, nil)
	}
	if s.usageArchiveFlush != nil {
		s.usageArchiveFlush(ctx)
	}
	return result, nil
}

// artifactDeleter deletes a session's artifact files and version rows. The
// production implementation is *artifactversions.Capturer.
type artifactDeleter interface {
	DeleteSession(ctx context.Context, id domain.SessionID) error
	DeleteFiles(ctx context.Context, sess domain.SessionRecord, ids map[string]domain.CountedArtifact) (kept []string, err error)
}

// artifactTracker lists a session's artifact files from its artifact rows and
// records what changed: a renamed file keeps its row. The production
// implementation is *artifactversions.Capturer.
type artifactTracker interface {
	Track(ctx context.Context, sess domain.SessionRecord, rows []domain.SessionArtifactRecord) ([]domain.SessionArtifactFile, error)
	Scan(ctx context.Context, sess domain.SessionRecord) error
}

// listArtifacts lists rec's artifact files, with each one's identity when a
// tracker is wired.
func (s *Service) listArtifacts(ctx context.Context, rec domain.SessionRecord, rows []domain.SessionArtifactRecord) ([]domain.SessionArtifactFile, error) {
	if s.artifactTracker != nil {
		return s.artifactTracker.Track(ctx, rec, rows)
	}
	observation, err := sessionartifacts.Observe(ctx, rec.Metadata.ArtifactDir, sessionartifacts.RegisteredPaths(rows))
	if err != nil {
		return nil, err
	}
	return observation.Apply(rows), nil
}

// DeleteArtifacts deletes a terminated session's artifact files, version
// history included, and its artifact rows, then reconciles its OutputType. The
// directory itself is kept, so a restored session starts with an empty one.
// Given ids, the artifact ID of each file the archive dialog counted by its
// path, it deletes only those files and keeps the others, or deletes nothing
// when one of them changed since. It returns the IDs of those it kept because
// another file was registered at their path during the delete.
// Only the user's archive choice calls this; kill, cleanup and the reaper
// never delete artifacts.
func (s *Service) DeleteArtifacts(ctx context.Context, id domain.SessionID, ids map[string]domain.CountedArtifact) (kept []string, err error) {
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return nil, toAPIError(err)
	}
	if !ok {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if !rec.IsTerminated {
		return nil, apierr.Conflict("SESSION_NOT_TERMINATED", "Archive the session before deleting its artifacts.", nil)
	}
	if s.artifactDeleter == nil {
		return nil, errors.Errorf("delete artifacts %s: no artifact deleter", id)
	}
	// The deleter only touches <dataDir>/artifacts/<id>. A row whose files live
	// elsewhere (written under another data dir) is refused rather than
	// reported deleted while its files stay where the UI reads them.
	if stored := rec.Metadata.ArtifactDir; stored != "" && filepath.Clean(stored) != sessionartifacts.Dir(s.dataDir, id) {
		return nil, errors.Errorf("delete artifacts %s: artifact dir %q is outside the data dir", id, stored)
	}
	if len(ids) > 0 {
		kept, err = s.artifactDeleter.DeleteFiles(ctx, rec, ids)
	} else {
		err = s.artifactDeleter.DeleteSession(ctx, id)
	}
	// Reconcile even after a failure: the files may already be gone while the
	// artifact rows were not dropped, and OutputType must follow what is on disk.
	if s.outputTypeReconciler != nil {
		if reconcileErr := s.outputTypeReconciler.ReconcileSessionOutputType(ctx, id); reconcileErr != nil && s.logger != nil {
			s.logger.Warn("reconcile output type after deleting artifacts", "session", id, "err", reconcileErr)
		}
	}
	return kept, err
}

// sessionDeleteCommander is optional so focused fakes keep implementing the
// stable commander surface.
type sessionDeleteCommander interface {
	DeleteSession(ctx context.Context, id domain.SessionID, cleanup bool) error
}

// Delete permanently removes a terminated session whose workspace is released,
// then its artifact files; with cleanup it first releases a worktree still on
// disk, never forced. The record goes first: a refused delete must not have
// already thrown the artifacts away.
func (s *Service) Delete(ctx context.Context, id domain.SessionID, cleanup bool) error {
	deleter, ok := s.manager.(sessionDeleteCommander)
	if !ok {
		return apierr.NotImplemented("SESSION_DELETE_UNSUPPORTED", "Session deletion is not supported by this daemon")
	}
	if err := deleter.DeleteSession(ctx, id, cleanup); err != nil {
		return toAPIError(err)
	}
	s.cancelTitleRefinement(id)
	s.deleteArtifactDir(ctx, id)
	// A kept record left by an earlier keeping delete that failed.
	s.forgetKeptArtifacts(ctx, id)
	return nil
}

// archivedSessionLister is optional so focused store fakes need not implement it.
type archivedSessionLister interface {
	ListReleasedArchivedSessions(ctx context.Context) ([]domain.ArchivedSession, error)
}

// DeleteExpired permanently deletes the archived sessions whose worktree is
// released and that were archived more than days ago. Their artifacts are
// kept, the way DeleteKeepingArtifacts keeps them: artifacts are deleted only
// when the person deletes them. A session left with only files the lists leave
// out, such as a .git directory, stays archived: the delete would take them,
// and nothing would show them once it is gone. So does one with files an
// interrupted archive set aside, whose saved versions the delete would take
// before the files are recovered. The store leaves out sessions with shared history, which the delete
// always refuses. A session the delete refuses for now (an operation running)
// or that is already gone is left for a later pass.
func (s *Service) DeleteExpired(ctx context.Context, days int) error {
	lister, ok := s.store.(archivedSessionLister)
	if !ok || days <= 0 {
		return nil
	}
	sessions, err := lister.ListReleasedArchivedSessions(ctx)
	if err != nil {
		return err
	}
	cutoff := s.now().AddDate(0, 0, -days)
	var errs []error
	for _, sess := range sessions {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if sess.ArchivedAt.After(cutoff) {
			continue
		}
		held, err := s.heldFromExpiry(ctx, sess.ID)
		if held {
			continue
		}
		if err == nil {
			err = s.DeleteKeepingArtifacts(ctx, sess.ID, false)
		}
		var apiErr *apierr.Error
		if err == nil || errors.As(err, &apiErr) && (apiErr.Kind == apierr.KindConflict || apiErr.Kind == apierr.KindNotFound) {
			continue
		}
		errs = append(errs, errors.Errorf("delete expired session %s: %w", sess.ID, err))
	}
	return errors.Join(errs...)
}

func (s *Service) heldFromExpiry(ctx context.Context, id domain.SessionID) (bool, error) {
	if pending, err := sessionartifacts.HasPendingFiles(s.dataDir, id); err != nil || pending {
		return pending, err
	}
	dir := sessionartifacts.Dir(s.dataDir, id)
	if listed, err := sessionartifacts.HasFiles(ctx, dir); err != nil || listed {
		return false, err
	}
	return sessionartifacts.HasUnlistedFiles(ctx, dir)
}

// deleteArtifactDir removes a deleted session's artifact directory. Failures
// are logged, not returned: the record is already gone.
func (s *Service) deleteArtifactDir(ctx context.Context, id domain.SessionID) {
	dir := sessionartifacts.Dir(s.dataDir, id)
	if s.artifactDeleter == nil || dir == "" {
		return
	}
	// The deleter waits out an in-flight capture, then leaves an empty
	// directory for a restore that cannot happen now, so remove that too.
	err := s.artifactDeleter.DeleteSession(ctx, id)
	if err == nil {
		err = os.Remove(dir)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) && s.logger != nil {
		s.logger.Warn("delete artifacts of deleted session", "session", id, "err", err)
	}
}

// RollbackSpawn deletes a seed-state session row, or falls back to a Kill if
// the session has spawn output. Used by the CLI to undo a `spawn --claim-pr`
// when the claim step fails, avoiding the orphan terminated row that a plain
// Kill would leave behind.
func (s *Service) RollbackSpawn(ctx context.Context, id domain.SessionID) (RollbackOutcome, error) {
	s.cancelTitleRefinement(id)
	deleted, killed, err := s.manager.RollbackSpawn(ctx, id)
	if err != nil {
		return RollbackOutcome{}, toAPIError(err)
	}
	return RollbackOutcome{Deleted: deleted, Killed: killed}, nil
}

// Send delegates agent messaging to the internal manager. attachment is an
// optional inline image (e.g. a browser-annotation snapshot) written into the
// session worktree and referenced from the delivered message.
func (s *Service) Send(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment) error {
	return toAPIError(s.manager.Send(ctx, id, message, attachment))
}

// SendWithOptions preserves authorship facts supplied by trusted UI surfaces.
func (s *Service) SendWithOptions(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) error {
	return toAPIError(s.manager.SendWithOptions(ctx, id, message, attachment, options))
}

// MessageQueued reports that a message just sent to id waits for its agent to
// be woken: a chat session whose agent is not running.
func (s *Service) MessageQueued(ctx context.Context, id domain.SessionID) bool {
	queued, ok := s.manager.(interface {
		ChatMessageQueued(context.Context, domain.SessionID) bool
	})
	return ok && queued.ChatMessageQueued(ctx, id)
}

// deliveryStateSender is a commander that reports what it knows about a
// message's delivery when the send returns.
type deliveryStateSender interface {
	SendWithDeliveryState(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) (ports.MessageDeliveryState, error)
}

// SendWithDeliveryState is SendWithOptions that also reports the delivery
// state. A commander that cannot report one is only known to have accepted it.
func (s *Service) SendWithDeliveryState(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) (ports.MessageDeliveryState, error) {
	if sender, ok := s.manager.(deliveryStateSender); ok {
		state, err := sender.SendWithDeliveryState(ctx, id, message, attachment, options)
		if errors.Is(err, domain.ErrClientMessageConflict) {
			return "", apierr.Conflict("CHAT_MESSAGE_IDEMPOTENCY_CONFLICT", domain.ErrClientMessageConflict.Error(), nil)
		}
		if options.ClientMessageID != "" && errors.Is(err, sessionmanager.ErrDeliveryUnconfirmed) {
			return "", apierr.Conflict("SESSION_DELIVERY_UNCONFIRMED",
				fmt.Sprintf("File delivery is uncertain. Check the receiving session before sending again. Retry only with the same files, message and --client-message-id %q.", options.ClientMessageID), nil)
		}
		return state, toAPIError(err)
	}
	if err := s.manager.SendWithOptions(ctx, id, message, attachment, options); err != nil {
		return "", toAPIError(err)
	}
	return ports.MessageDeliveryAccepted, nil
}

// Rename updates the user-facing session display name.
//
// The project orchestrator is refused: the app labels it "Orchestrator" rather
// than by its display name, so a rename looked like it did nothing. The check is
// on the target's kind because the request carries no caller, which also stops
// the orchestrator agent from renaming itself through `ao session rename`.
func (s *Service) Rename(ctx context.Context, id domain.SessionID, displayName string) error {
	displayName = strings.TrimSpace(displayName)
	if displayName == "" {
		return apierr.Invalid("DISPLAY_NAME_REQUIRED", "Display name is required", nil)
	}
	if utf8.RuneCountInString(displayName) > maxDisplayNameLen {
		return apierr.Invalid("DISPLAY_NAME_TOO_LONG", fmt.Sprintf("Display name must be %d characters or fewer", maxDisplayNameLen), nil)
	}
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return errors.Errorf("rename %s: %w", id, err)
	}
	if !ok {
		return apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.Kind == domain.KindOrchestrator {
		return apierr.Invalid("ORCHESTRATOR_RENAME_UNSUPPORTED", "The project orchestrator cannot be renamed", nil)
	}
	renamed, err := s.store.RenameSession(ctx, id, displayName, time.Now().UTC())
	if err != nil {
		wrapped := errors.Errorf("rename %s: %w", id, err)
		s.recordRenamed(ctx, id, rec.DisplayName, displayName, domain.ActivityStatusFailed, wrapped)
		return wrapped
	}
	if !renamed {
		missing := apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
		s.recordRenamed(ctx, id, rec.DisplayName, displayName, domain.ActivityStatusFailed, missing)
		return missing
	}
	s.recordRenamed(ctx, id, rec.DisplayName, displayName, domain.ActivityStatusCompleted, nil)
	return nil
}

// SetPreview persists the browser preview URL for a session and returns the
// refreshed read model. The URL is taken verbatim from the caller (the
// controller resolves it, either an explicit target or an autodetected entry).
// Persisting it via the store fans out a session_updated CDC event through the
// sessions_cdc_update trigger, mirroring how other session mutations surface on
// the live event stream.
func (s *Service) SetPreview(ctx context.Context, id domain.SessionID, previewURL string) (domain.Session, error) {
	updated, err := s.store.SetSessionPreviewURL(ctx, id, previewURL, time.Now().UTC())
	if err != nil {
		return domain.Session{}, errors.Errorf("set preview url %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

func (s *Service) lockOwner(ctx context.Context, id domain.SessionID) (func(), error) {
	done := make(chan struct{})
	for {
		current, busy := s.ownerLocks.LoadOrStore(id, done)
		if !busy {
			return func() { s.ownerLocks.Delete(id); close(done) }, nil
		}
		wait, _ := current.(chan struct{})
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (s *Service) lockAutomationOwner(ctx context.Context, id domain.SessionID, ownerID string) (func(), error) {
	unlock, err := s.lockOwner(ctx, id)
	if err != nil {
		return nil, err
	}
	session, found, err := s.store.GetSession(ctx, id)
	if err != nil || !found || session.OwnerID != ownerID {
		unlock()
		return nil, err
	}
	return unlock, nil
}

// ResumeAutomationAgent resumes a scheduled session under its current owner's claim.
func (s *Service) ResumeAutomationAgent(ctx context.Context, id domain.SessionID, ownerID string) error {
	return s.WithAutomationOwner(ctx, id, ownerID, func() error {
		_, err := s.ResumeAgentQuietly(ctx, id)
		return err
	})
}

// WithAutomationOwner runs change only while the session still belongs to the schedule's bot.
func (s *Service) WithAutomationOwner(ctx context.Context, id domain.SessionID, ownerID string, change func() error) error {
	if ownerID != "" {
		unlock, err := s.lockAutomationOwner(ctx, id, ownerID)
		if err != nil {
			return err
		}
		if unlock == nil {
			return errors.Errorf("automation no longer owns session %s", id)
		}
		defer unlock()
	}
	return change()
}

// RequestAutomationKill closes a session only while it still belongs to the schedule's bot.
func (s *Service) RequestAutomationKill(ctx context.Context, id domain.SessionID, ownerID string) (sessionmanager.KillResult, error) {
	if ownerID != "" {
		unlock, err := s.lockAutomationOwner(ctx, id, ownerID)
		if err != nil || unlock == nil {
			return sessionmanager.KillResult{}, err
		}
		defer unlock()
	}
	return s.RequestKill(ctx, id)
}

// SetOwner records the outside bot that owns a session, or clears it with
// empty values.
func (s *Service) SetOwner(ctx context.Context, id domain.SessionID, ownerID, ownerName string) error {
	unlock, err := s.lockOwner(ctx, id)
	if err != nil {
		return err
	}
	defer unlock()
	updated, err := s.store.SetSessionOwner(ctx, id, ownerID, ownerName, time.Now().UTC())
	if err != nil {
		return errors.Errorf("set owner %s: %w", id, err)
	}
	if !updated {
		return apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return nil
}

// SetTerminateOnPRMerge persists the user's merge-completion lifecycle policy
// and returns the refreshed read model.
func (s *Service) SetTerminateOnPRMerge(ctx context.Context, id domain.SessionID, terminate bool) (domain.Session, error) {
	updated, err := s.store.SetSessionTerminateOnPRMerge(ctx, id, terminate, time.Now().UTC())
	if err != nil {
		return domain.Session{}, errors.Errorf("set terminate-on-pr-merge %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// SetAutoInjectReview persists whether new SCM and AO review feedback should be sent to the session.
func (s *Service) SetAutoInjectReview(ctx context.Context, id domain.SessionID, autoInject bool) (domain.Session, error) {
	updated, err := s.store.SetSessionAutoInjectReview(ctx, id, autoInject, time.Now().UTC())
	if err != nil {
		return domain.Session{}, errors.Errorf("set auto-inject review %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// SetAutoInjectCI persists the CI-failure and merge-conflict policies together
// for the session and its PRs, for clients that predate SetAutoFix.
func (s *Service) SetAutoInjectCI(ctx context.Context, id domain.SessionID, autoInject bool) (domain.Session, error) {
	updated, err := s.store.SetSessionAutoInjectCI(ctx, id, autoInject, time.Now().UTC())
	if err != nil {
		return domain.Session{}, errors.Errorf("set auto-inject CI %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// SetParent records which session started id, for a session created before
// spawns recorded it. An empty parent clears the link. The parent must exist
// and must not be id or one of the sessions id started. Only a cross-project
// spawn can link a worker to an orchestrator.
func (s *Service) SetParent(ctx context.Context, id, parent domain.SessionID) (domain.Session, error) {
	s.parentMu.Lock()
	defer s.parentMu.Unlock()
	var link *domain.SessionID
	if parent != "" {
		if rec, ok, err := s.store.GetSession(ctx, id); err != nil {
			return domain.Session{}, errors.Errorf("set parent %s: %w", id, err)
		} else if ok && rec.Kind == domain.KindOrchestrator {
			return domain.Session{}, apierr.Invalid("ORCHESTRATOR_HAS_NO_PARENT", "An orchestrator is the root of its project and has no parent", map[string]any{"sessionId": id})
		}
		seen := map[domain.SessionID]bool{}
		for ancestor := parent; ancestor != "" && !seen[ancestor]; {
			if ancestor == id {
				return domain.Session{}, apierr.Invalid("PARENT_SESSION_CYCLE", "A session cannot be its own ancestor", map[string]any{"sessionId": id, "parentSessionId": parent})
			}
			seen[ancestor] = true
			rec, ok, err := s.store.GetSession(ctx, ancestor)
			if err != nil {
				return domain.Session{}, errors.Errorf("set parent %s: %w", id, err)
			}
			if !ok {
				if ancestor == parent {
					return domain.Session{}, apierr.NotFound("PARENT_SESSION_NOT_FOUND", "Unknown parent session")
				}
				break
			}
			if ancestor == parent && rec.Kind == domain.KindOrchestrator {
				return domain.Session{}, apierr.Invalid("PARENT_IS_ORCHESTRATOR", "An orchestrator cannot be assigned as a parent", map[string]any{"parentSessionId": parent})
			}
			ancestor = rec.ParentSessionID
		}
		link = &parent
	}
	updated, err := s.store.SetSessionParent(ctx, id, link, s.now())
	if err != nil {
		return domain.Session{}, errors.Errorf("set parent %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// What archiving a session does with the live sessions it started.
const (
	// ArchiveChildrenReparent moves each live child up to the archived
	// session's own parent. A session with no parent keeps its children: there
	// is nowhere to move them, and unlinking them would lose who started them.
	ArchiveChildrenReparent = "reparent"
	// ArchiveChildrenArchive archives every live descendant with it.
	ArchiveChildrenArchive = "archive"
)

// CheckArchiveChildren refuses an archive's children choice that is neither
// empty, "reparent" nor "archive", so it can be checked before anything changes.
func CheckArchiveChildren(choice string) error {
	if choice != "" && choice != ArchiveChildrenReparent && choice != ArchiveChildrenArchive {
		return apierr.Invalid("INVALID_ARCHIVE_CHILDREN", "children must be reparent or archive", map[string]any{"children": choice})
	}
	return nil
}

// SettleChildrenForArchive applies an archive's choice for the live sessions
// id started, once id itself is archived. An empty choice leaves them linked
// to id. Only sessions in id's own project are touched: the caller's access was
// checked for that project alone.
func (s *Service) SettleChildrenForArchive(ctx context.Context, id domain.SessionID, choice string) error {
	if err := CheckArchiveChildren(choice); err != nil || choice == "" {
		return err
	}
	// Wait for spawns that name a parent to commit, and hold off new ones, so
	// the snapshot below has every child; see spawnFence.
	s.spawnFence.Lock()
	defer s.spawnFence.Unlock()
	if choice == ArchiveChildrenReparent {
		// Read the links and move them under one lock, as SetParent does.
		s.parentMu.Lock()
		defer s.parentMu.Unlock()
	}
	all, err := s.store.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("list the sessions %s started: %w", id, err)
	}
	var self domain.SessionRecord
	for _, rec := range all {
		if rec.ID == id {
			self = rec
		}
	}
	if choice == ArchiveChildrenReparent && self.ParentSessionID == "" {
		return nil
	}
	// Archived sessions stay in the index so the walk below reaches the live
	// sessions they started.
	children := map[domain.SessionID][]domain.SessionID{}
	live := map[domain.SessionID]bool{}
	for _, rec := range all {
		live[rec.ID] = !rec.IsTerminated
		if rec.ParentSessionID != "" && rec.ProjectID == self.ProjectID {
			children[rec.ParentSessionID] = append(children[rec.ParentSessionID], rec.ID)
		}
	}
	// Walks through archived sessions. "reparent" moves each live session whose
	// nearest live ancestor is id; "archive" archives every live descendant, so
	// no grandchild stays live under an archived parent. A session that cannot
	// be moved or archived is reported and the walk goes on.
	var failed []error
	seen := map[domain.SessionID]bool{id: true}
	for queue := children[id]; len(queue) > 0; {
		child := queue[0]
		queue = queue[1:]
		if seen[child] {
			continue
		}
		seen[child] = true
		if !live[child] {
			queue = append(queue, children[child]...)
			continue
		}
		if choice == ArchiveChildrenReparent {
			if _, err := s.store.SetSessionParent(ctx, child, &self.ParentSessionID, s.now()); err != nil {
				failed = append(failed, errors.Errorf("move %s up from %s: %w", child, id, err))
			}
			continue
		}
		queue = append(queue, children[child]...)
		if _, err := s.RequestKill(ctx, child); err != nil {
			failed = append(failed, errors.Errorf("archive %s with %s: %w", child, id, err))
		}
	}
	return errors.Join(failed...)
}

// SetAutoFix persists the named automatic fixing switches for the session and
// its PRs together.
func (s *Service) SetAutoFix(ctx context.Context, id domain.SessionID, switches domain.AutoFixSwitches) (domain.Session, error) {
	updated, err := s.store.SetSessionAutoFix(ctx, id, switches, time.Now().UTC())
	if err != nil {
		return domain.Session{}, errors.Errorf("set automatic fixing %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// Pin marks a session as pinned and returns the refreshed read model.
func (s *Service) Pin(ctx context.Context, id domain.SessionID) (domain.Session, error) {
	now := s.now()
	updated, err := s.store.SetSessionPinned(ctx, id, true, &now, now)
	if err != nil {
		return domain.Session{}, errors.Errorf("pin %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// Unpin marks a session as unpinned and returns the refreshed read model.
func (s *Service) Unpin(ctx context.Context, id domain.SessionID) (domain.Session, error) {
	now := s.now()
	updated, err := s.store.SetSessionPinned(ctx, id, false, nil, now)
	if err != nil {
		return domain.Session{}, errors.Errorf("unpin %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// SetReviewerHarness persists the reviewer selected for this session. Empty
// clears the preference and restores the project-level fallback.
func (s *Service) SetReviewerHarness(ctx context.Context, id domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig) (domain.Session, error) {
	if harness != "" && !harness.IsKnown() {
		return domain.Session{}, apierr.Invalid("UNKNOWN_REVIEWER_HARNESS", "Unknown reviewer harness", nil)
	}
	if err := config.Validate(); err != nil {
		return domain.Session{}, apierr.Invalid("INVALID_REVIEWER_CONFIG", "Invalid reviewer config", map[string]any{"detail": err.Error()})
	}
	updated, err := s.store.SetSessionReviewerConfig(ctx, id, harness, config, time.Now().UTC())
	if err != nil {
		return domain.Session{}, errors.Errorf("set reviewer config %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// SetAutoReview enables or disables daemon-side review automation for a session.
func (s *Service) SetAutoReview(ctx context.Context, id domain.SessionID, enabled bool) (domain.Session, error) {
	updated, err := s.store.SetSessionAutoReview(ctx, id, enabled, s.now())
	if err != nil {
		return domain.Session{}, errors.Errorf("set auto review %s: %w", id, err)
	}
	if !updated {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s.Get(ctx, id)
}

// Cleanup delegates terminal workspace cleanup to the internal manager and
// reports both reclaimed and preserved (skipped) workspaces.
func (s *Service) Cleanup(ctx context.Context, project domain.ProjectID) (CleanupOutcome, error) {
	res, err := s.manager.Cleanup(ctx, project)
	if err != nil {
		return CleanupOutcome{}, err
	}
	out := CleanupOutcome{
		Cleaned:     res.Cleaned,
		AlreadyGone: res.AlreadyGone,
		Skipped:     make([]CleanupSkipped, 0, len(res.Skipped)),
	}
	if out.Cleaned == nil {
		out.Cleaned = []domain.SessionID{}
	}
	if out.AlreadyGone == nil {
		out.AlreadyGone = []domain.SessionID{}
	}
	for _, skip := range res.Skipped {
		out.Skipped = append(out.Skipped, CleanupSkipped{SessionID: skip.SessionID, Code: skip.Code, Reason: skip.Reason})
	}
	return out, nil
}

// TeardownProject stops every live session in a project concurrently, then asks
// the session manager to reclaim terminal workspaces. The expensive per-session
// work (agent/runtime shutdown, controller teardown) is independent, so running
// the kills in parallel is what makes removing a many-session project fast;
// sessions of the same project that reach the shared repository are serialized
// by the workspace adapter's per-repo teardown lock. Dirty worktrees are
// preserved by Kill and Cleanup; callers only see hard teardown failures.
func (s *Service) TeardownProject(ctx context.Context, project domain.ProjectID) error {
	recs, err := s.listRecords(ctx, project)
	if err != nil {
		return err
	}
	errs := make([]error, len(recs))
	var wg sync.WaitGroup
	for i := range recs {
		if recs[i].IsTerminated {
			continue
		}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if _, err := s.Kill(ctx, recs[i].ID); err != nil {
				errs[i] = err
			}
		}(i)
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	_, err = s.Cleanup(ctx, project)
	return err
}

// List returns sessions as enriched display models after applying API filters.
func (s *Service) List(ctx context.Context, filter ListFilter) ([]domain.Session, error) {
	liveOnly := filter.ProjectID == "" && filter.Active != nil && *filter.Active
	page, err := s.listPage(ctx, filter, liveOnly)
	if err != nil {
		return nil, err
	}
	return page.Sessions, nil
}

// ListPage lists the sessions matching filter, one page at a time when
// filter.Limit is set, and reports the archive an active-only list left out.
// The page is chosen from the stored rows before any read-model facts are
// loaded, so a page of an archive of thousands costs a page's worth of reads.
// A PR-state filter adds one narrow read of the PR table (session and time
// only), not the card facts of every candidate.
func (s *Service) ListPage(ctx context.Context, filter ListFilter) (ListPage, error) {
	return s.listPage(ctx, filter, false)
}

type orchestratorSessionLister interface {
	ListOrchestratorSessions(ctx context.Context) ([]domain.SessionRecord, error)
}

func (s *Service) listPage(ctx context.Context, filter ListFilter, liveOnly bool) (ListPage, error) {
	recoveryRevision := s.statusRecoveryRevision()
	if filter.Limit < 0 || filter.Limit > MaxListLimit {
		return ListPage{}, apierr.Invalid("INVALID_SESSION_LIMIT", fmt.Sprintf("Session list limit must be between 1 and %d", MaxListLimit), nil)
	}
	var after *listPageKey
	if filter.Cursor != "" {
		if filter.Limit == 0 {
			return ListPage{}, invalidSessionCursor()
		}
		key, err := decodeSessionCursor(filter.Cursor)
		if err != nil {
			return ListPage{}, err
		}
		after = &key
	}
	var recs []domain.SessionRecord
	var err error
	if liveOnly {
		recs, err = s.store.ListLiveSessions(ctx)
	} else if lister, ok := s.store.(orchestratorSessionLister); ok && filter.ProjectID == "" && filter.OrchestratorOnly {
		recs, err = lister.ListOrchestratorSessions(ctx)
	} else {
		recs, err = s.listRecords(ctx, filter.ProjectID)
	}
	if err != nil {
		return ListPage{}, err
	}
	matched, archive := selectSessionRecords(recs, filter)
	page := ListPage{Archived: archive}
	keyOf := pageKeyOf
	if filter.PRState != "" {
		var reachedAt map[domain.SessionID]time.Time
		matched, reachedAt, err = s.selectByPRState(ctx, matched, filter.PRState)
		if err != nil {
			return ListPage{}, err
		}
		total := len(matched)
		page.Total = &total
		// The archive summary sizes a list without the PR filter; with it the
		// total is the count that matters.
		page.Archived = nil
		keyOf = func(rec domain.SessionRecord) listPageKey {
			return listPageKey{updatedAt: reachedAt[rec.ID], id: rec.ID}
		}
		sortSessionRecords(matched, keyOf)
		page.Version = prStateListVersion(matched, reachedAt)
	}
	if filter.Limit > 0 {
		matched, page.NextCursor = pageSessionRecords(matched, keyOf, after, filter.Limit)
	}
	page.Sessions, err = s.sessionsFromRecords(ctx, matched, recoveryRevision)
	if err != nil {
		return ListPage{}, err
	}
	return page, nil
}

// sessionsFromRecords builds the read model for already-selected rows, batching
// every per-session fact read so the cost does not grow with the row count.
func (s *Service) sessionsFromRecords(ctx context.Context, filtered []domain.SessionRecord, recoveryRevision uint64) ([]domain.Session, error) {
	ids := make([]domain.SessionID, 0, len(filtered))
	var archived []domain.SessionID
	for _, rec := range filtered {
		ids = append(ids, rec.ID)
		if rec.IsTerminated {
			archived = append(archived, rec.ID)
		}
	}
	prsBySession, err := s.store.ListPRFactsForSessions(ctx, ids)
	if err != nil {
		return nil, errors.Errorf("list pr facts: %w", err)
	}
	runsBySession, err := s.store.ListCurrentHeadReviewRunsForSessions(ctx, ids)
	if err != nil {
		return nil, errors.Errorf("list review runs: %w", err)
	}
	interrupted, err := s.store.ListInterruptedSessions(ctx, ids)
	if err != nil {
		return nil, errors.Errorf("list interrupted sessions: %w", err)
	}
	claims, err := s.store.ListReportClaims(ctx, ids)
	if err != nil {
		return nil, errors.Errorf("list latest report claims: %w", err)
	}
	artifactsBySession, err := s.store.ListSessionArtifactsForSessions(ctx, ids)
	if err != nil {
		return nil, errors.Errorf("list session artifacts: %w", err)
	}
	var cleanupBySession map[domain.SessionID]domain.SessionCleanupRecord
	if len(archived) > 0 {
		if cleanupBySession, err = s.store.ListSessionCleanupFactsForSessions(ctx, archived); err != nil {
			return nil, errors.Errorf("list workspace cleanup facts: %w", err)
		}
	}
	titles := s.storedTerminalTitles(ctx, ids)
	turnErrors := s.failedLatestTurns(ctx, filtered)
	overlay := s.activityOverlay(ctx, filtered)
	out := make([]domain.Session, 0, len(filtered))
	for _, rec := range filtered {
		facts, found := cleanupBySession[rec.ID]
		sess, err := s.toSessionWithFacts(ctx, rec, prsBySession[rec.ID], runsBySession[rec.ID], interrupted[rec.ID], claims[rec.ID], artifactsBySession[rec.ID], currentWorkspaceCleanup(rec, facts, found), overlay)
		if err != nil {
			return nil, err
		}
		sess.TerminalTitle = presentedTerminalTitle(rec, titles[rec.ID])
		sess.LastTurnError = turnErrors[rec.ID]
		out = append(out, sess)
	}
	if s.statusRecoveryRevision() != recoveryRevision {
		for i := range out {
			out[i].StatusReadiness = "checking"
		}
	}
	return out, nil
}

func (s *Service) statusRecoveryRevision() uint64 {
	if recovery, ok := s.manager.(interface{ StatusRecoveryRevision() uint64 }); ok {
		return recovery.StatusRecoveryRevision()
	}
	return 0
}

func (s *Service) listRecords(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error) {
	if project == "" {
		recs, err := s.store.ListAllSessions(ctx)
		if err != nil {
			return nil, errors.Errorf("list all sessions: %w", err)
		}
		return recs, nil
	}
	recs, err := s.store.ListSessions(ctx, project)
	if err != nil {
		return nil, errors.Errorf("list %s: %w", project, err)
	}
	return recs, nil
}

func matchesSessionFilter(rec domain.SessionRecord, filter ListFilter) bool {
	if rec.IsTaskPreparation || rec.RequestedOutput == domain.RequestedOutputRoutine || (rec.Kind == domain.KindSubagent) != (filter.Kind == domain.KindSubagent) {
		return false
	}
	if filter.Active != nil && rec.IsTerminated == *filter.Active {
		return false
	}
	switch filter.Kind {
	case domain.KindOrchestrator:
		if rec.Kind != domain.KindOrchestrator {
			return false
		}
	case domain.KindWorker:
		if rec.Kind == domain.KindOrchestrator {
			return false
		}
	}
	if filter.OrchestratorOnly && rec.Kind != domain.KindOrchestrator {
		return false
	}
	if filter.Fresh && rec.IsTerminated {
		return false
	}
	if filter.ParentSessionID != "" && rec.ParentSessionID != filter.ParentSessionID {
		return false
	}
	return true
}

// GetRecord reads a session's stored row without the read model Get builds on
// top (PR facts, review runs, artifact listing, agent switch). It serves hot
// paths that need only stored fields, such as the preview proxy, which runs
// once for every module a dev server serves.
func (s *Service) GetRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, errors.Errorf("get %s: %w", id, err)
	}
	if !ok || rec.IsTaskPreparation {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return rec, nil
}

// GetAttachmentRecord returns the stored row for a session or held task
// preparation whose staged attachments may be previewed, renewing a
// preparation's expiry so reading its staged files counts as use.
func (s *Service) GetAttachmentRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, errors.Errorf("get %s: %w", id, err)
	}
	if !ok {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.renewTaskPreparation(rec)
	return rec, nil
}

// Get returns one session as an enriched display model, or an apierr.NotFound
// (SESSION_NOT_FOUND) if it is absent.
func (s *Service) Get(ctx context.Context, id domain.SessionID) (domain.Session, error) {
	recoveryRevision := s.statusRecoveryRevision()
	rec, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return domain.Session{}, errors.Errorf("get %s: %w", id, err)
	}
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.IsTaskPreparation {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	sess, err := s.toSession(ctx, rec)
	if err != nil {
		return domain.Session{}, err
	}
	if s.statusRecoveryRevision() != recoveryRevision {
		sess.StatusReadiness = "checking"
	}
	return sess, nil
}

func (s *Service) toSessionWithFacts(ctx context.Context, rec domain.SessionRecord, prs []domain.PRFacts, runs []domain.CurrentHeadReviewRun, interrupted bool, claims domain.ReportClaims, artifactRows []domain.SessionArtifactRecord, cleanup domain.SessionCleanupRecord, overlay map[domain.SessionID]domain.ActivityState) (domain.Session, error) { //nolint:unparam // Every read-model caller propagates this error.
	// A row created before artifact_dir existed carries it as '' (the
	// migration's default) even though session_manager always prompts the
	// agent to write into the deterministic dataDir/artifacts/<id> path.
	// Fall back to that derived path here so the file listing and preview
	// root (sess.Metadata.ArtifactDir, read directly by the preview
	// controller) are correct on this read, rather than waiting for
	// lifecycle.Manager.ReconcileSessionOutputType's next poll tick to
	// persist the backfill.
	//
	// The artifact-output poller skips terminated sessions (nothing more can
	// happen to a session that is done), so a terminated row would never get
	// durably repaired through that path alone. Trigger the same reconcile
	// here, on read, unconditionally of IsTerminated, in two cases: a legacy
	// row whose ArtifactDir was empty, and a row whose persisted type does not
	// yet record artifact files that exist on disk (the agent wrote output and
	// the session ended before any reconcile ran). Both are one-time
	// self-healing writes, not a recurring per-read cost.
	backfilledArtifactDir := false
	if rec.Metadata.ArtifactDir == "" {
		if dir := sessionartifacts.Dir(s.dataDir, rec.ID); dir != "" {
			rec.Metadata.ArtifactDir = dir
			backfilledArtifactDir = true
		}
	}
	artifactFiles, err := s.listArtifacts(ctx, rec, artifactRows)
	if err != nil {
		// An unwalkable artifact root must not fail the session read (and with
		// it the whole board); the artifact list is simply empty for this read.
		if s.logger != nil {
			s.logger.Warn("list session artifacts", "session", rec.ID, "err", err)
		}
		artifactFiles = nil
	}
	s.shareLinks.Apply(rec.ID, artifactFiles)
	if backfilledArtifactDir || (len(artifactFiles) > 0) != rec.OutputType.HasArtifact() {
		// Reflect the repair in this response's OutputType too, not just
		// future ones: the persisted write below lands asynchronously
		// relative to this read.
		rec.OutputType = sessionartifacts.DeriveOutputType(len(prs), len(artifactFiles))
		if s.outputTypeReconciler != nil {
			if err := s.outputTypeReconciler.ReconcileSessionOutputType(ctx, rec.ID); err != nil && s.logger != nil {
				s.logger.Warn("reconcile output type on read", "session", rec.ID, "err", err)
			}
		}
	}
	runs = canonicalizeCurrentHeadReviewRuns(prs, runs)
	prs = clearStaleChangesRequested(deduplicatePRFacts(prs), runs)
	return s.buildSession(rec, prs, runs, interrupted, claims, artifactFiles, cleanup, overlay), nil
}

func (s *Service) buildSession(rec domain.SessionRecord, prs []domain.PRFacts, runs []domain.CurrentHeadReviewRun, interrupted bool, claims domain.ReportClaims, artifactFiles []domain.SessionArtifactFile, cleanup domain.SessionCleanupRecord, overlay map[domain.SessionID]domain.ActivityState) domain.Session {
	workerIdle := rec.Activity.State == domain.ActivityIdle
	recorded := rec
	rec = withActivityOverlay(rec, overlay)
	onlySubagentsActive := workerIdle && rec.Activity.State == domain.ActivityActive
	// Both derivations read the clock once, from the same instant: they share
	// the no-signal rule, and two reads could put them either side of its grace
	// period and have the card contradict its own status.
	now := s.now()
	// rec.OutputType is the persisted column (lifecycle.Manager.
	// ReconcileSessionOutputType is the sole writer); it is deliberately not
	// recomputed here so the API and Kanban see the same durable
	// classification rather than a value that can differ read to read.
	if s.followUps != nil {
		for i := range prs {
			if plan, ok := s.followUps.FollowUpPlan(prs[i].URL); ok {
				prs[i].FollowUp = plan
			}
		}
	}
	var declared, blocking []domain.PRBlockLink
	if s.blockers != nil {
		urls := make([]string, 0, len(prs))
		for _, pr := range prs {
			urls = append(urls, pr.URL)
		}
		declared, blocking = s.blockers.DeclaredBlockers(rec.ID), s.blockers.DeclaredBlocking(rec.ID, urls)
	}
	presentation := deriveKanbanPresentation(rec, prs, runs, interrupted, onlySubagentsActive, claims, declared, blocking, now, s.harnessSignals(rec.Harness))
	readiness := "ready"
	if recovery, ok := s.manager.(interface {
		SessionStatusReadiness(domain.SessionRecord) string
	}); ok {
		readiness = recovery.SessionStatusReadiness(recorded)
	}
	status := deriveStatus(rec, prs, now, s.harnessSignals(rec.Harness))
	blockedBy, blocks := sessionBlockers(rec.ID, prs, declared, blocking)
	if s.statusObserver != nil {
		s.statusObserver(rec, status, now)
	}
	return domain.Session{
		SessionRecord:              rec,
		WorkspaceCleanup:           cleanup.WorkspaceDisposition,
		WorkspaceCleanupReportOnly: cleanup.ReportOnly,
		WorkspacePublished:         strings.TrimSpace(rec.Metadata.WorkspacePath) != "",
		StatusReadiness:            readiness,
		NeedsResume:                rec.NeedsImportResume(),
		ChatProviderPreserved: rec.Mode == domain.SessionModeChat && !rec.IsTerminated &&
			s.chatProviderPreserved != nil && s.chatProviderPreserved(rec.ID),
		Status:           status,
		SCMStatus:        deriveSCMStatus(prs),
		KanbanColumn:     presentation.Column,
		DisplayStatus:    presentation.DisplayStatus,
		NextStep:         presentation.NextStep,
		NextStepLinks:    presentation.NextStepLinks,
		BlockedBy:        blockedBy,
		Blocks:           blocks,
		BaseFailure:      sessionBaseFailure(prs),
		TerminalHandleID: rec.Metadata.RuntimeHandleID,
		ArtifactFiles:    artifactFiles,
		PRs:              prs,
	}
}

func (s *Service) toFreshSession(rec domain.SessionRecord) domain.Session {
	if rec.Metadata.ArtifactDir == "" {
		rec.Metadata.ArtifactDir = sessionartifacts.Dir(s.dataDir, rec.ID)
	}
	// A session just spawned has filed no reports yet.
	return s.buildSession(rec, nil, nil, false, domain.ReportClaims{}, nil, domain.SessionCleanupRecord{}, nil)
}

// toAPIError maps the session engine's sentinel errors to their REST API
// equivalents; an unrecognized error passes through and surfaces as a 500.
func toAPIError(err error) error {
	original := ownership.Own(err, ownership.OwnerHTTP)
	// An API error keeps its cause, which can match a sentinel again; mapping it
	// a second time would rewrite the message it already carries.
	if errors.As(original, new(*apierr.Error)) {
		return original
	}
	return ownership.Preserve(original, withAPICause(mapSessionError(original), original))
}

// withAPICause keeps the failure behind an API error that a mapping built from
// it, so crash reports show where the failure began and not only where it was
// translated. The response is unchanged: the envelope renders only the code
// and message. A shared package-level API error is copied, never modified.
func withAPICause(mapped, cause error) error {
	var api *apierr.Error
	if !errors.As(mapped, &api) || api.Cause != nil || cause == nil {
		return mapped
	}
	// A cause that already holds an API error was passed through, not mapped.
	var inner *apierr.Error
	if errors.As(cause, &inner) {
		return mapped
	}
	withCause := *api
	withCause.Cause = cause
	return &withCause
}

func mapSessionError(err error) error {
	var relaunchErr *sessionmanager.RelaunchError
	var importRefusedErr *ports.ImportRefusedError
	var cleanupRefused *sessionmanager.CleanupRefusedError
	var tooOldErr *ports.ChatAgentVersionError
	var openCodeHistoryErr ports.OpenCodeHistoryError
	switch {
	case err == nil:
		return nil
	case errors.Is(err, sessionmanager.ErrNotFound):
		return apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	case errors.Is(err, ErrPRNotOpen):
		return apierr.Conflict("PR_NOT_OPEN", "PR is not open", nil)
	case errors.Is(err, ports.ErrAgentAccountUnknown):
		return apierr.NotFound("AGENT_ACCOUNT_NOT_FOUND", "Unknown agent account")
	case errors.Is(err, ports.ErrAgentAccountProviderMismatch):
		return apierr.Invalid("AGENT_ACCOUNT_PROVIDER_MISMATCH", "The account is for a different agent", nil)
	case errors.Is(err, ports.ErrAgentAccountDefaultUnusable):
		return apierr.Conflict("AGENT_ACCOUNT_DEFAULT_UNUSABLE", "The default account is signed out or now holds another login, and no other account is signed in. Sign one in again in Settings.", nil)
	case errors.Is(err, ports.ErrAgentAccountSignedOut):
		return apierr.Conflict("AGENT_ACCOUNT_SIGNED_OUT", "The account is signed out; sign it in again first", nil)
	case errors.Is(err, ports.ErrAgentAccountUnchanged):
		return apierr.Conflict("AGENT_ACCOUNT_UNCHANGED", "The session already uses this account", nil)
	case errors.Is(err, ports.ErrAgentAccountImportPinned):
		return apierr.Conflict("AGENT_ACCOUNT_IMPORT_PINNED", "This imported conversation resumes in its own agy folder, so it stays on this computer's own login and cannot move to a saved account.", nil)
	case errors.Is(err, ports.ErrAgentAccountNeedsDeveloperMode):
		return apierr.Conflict("AGENT_ACCOUNT_UNSHARED",
			"Turn on Windows Developer Mode to use this account: search Windows Settings for Developer Mode (System > Advanced on Windows 11 25H2 and later).",
			map[string]any{"windowsDeveloperMode": true})
	case errors.Is(err, ports.ErrAgentAccountUnshared):
		return apierr.Conflict("AGENT_ACCOUNT_UNSHARED",
			"Orchestrator cannot link this account's folder to this computer's history.", nil)
	case errors.Is(err, sessionmanager.ErrSessionMoved):
		return apierr.Conflict("SESSION_MOVED", "This session moved to the cloud. Open it there.", nil)
	case errors.Is(err, sessionmanager.ErrNotRestorable):
		return apierr.Conflict("SESSION_NOT_RESTORABLE", "Session is not restorable", nil)
	case errors.Is(err, sessionmanager.ErrTerminated):
		return apierr.Conflict("SESSION_TERMINATED", "Session is terminated", nil)
	case errors.Is(err, sessionmanager.ErrSessionNotTerminated):
		return apierr.Conflict("SESSION_NOT_TERMINATED", "Archive the session before deleting it.", nil)
	case errors.As(err, &cleanupRefused):
		return apierr.Conflict("WORKSPACE_CLEANUP_REFUSED", "The worktree was kept, so the session was not deleted: "+cleanupRefused.Reason,
			map[string]any{"code": string(cleanupRefused.Code)})
	case errors.Is(err, sessionmanager.ErrWorkspaceNotReleased):
		return apierr.Conflict("WORKSPACE_NOT_RELEASED",
			"The session's worktree has not been cleaned up yet. Run `ao session cleanup` first.", nil)
	case errors.Is(err, domain.ErrSessionHistoryShared):
		return apierr.Conflict("SESSION_HISTORY_SHARED",
			"This session's turns belong to a conversation that outlives it, so it cannot be deleted.", nil)
	case errors.Is(err, chatsvc.ErrNoController), errors.Is(err, chatsvc.ErrNotProvisioning):
		// A chat session whose controller stopped or never started. Same answer
		// steer-or-send gives, so clients can offer a resume instead of a 500.
		return apierr.Conflict("CHAT_CONTROLLER_NOT_READY",
			"the agent controller for this session is not running", nil)
	case errors.Is(err, chatsvc.ErrNoUsageLimitedTurn), errors.Is(err, sessionmanager.ErrResumeTurnChanged):
		return apierr.Conflict("CHAT_USAGE_LIMIT_NOT_HELD", err.Error(), nil)
	case errors.Is(err, chatsvc.ErrNotChatMode):
		return apierr.Conflict("SESSION_MODE_MISMATCH", "Only a Chat session can resume a usage-limited request", nil)
	case errors.Is(err, sessionmanager.ErrSessionMovedToHost):
		return apierr.Conflict("SESSION_MOVED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrTransferPending):
		return apierr.Conflict("TRANSFER_PENDING", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrAgentExited):
		return apierr.Conflict("AGENT_EXITED",
			"The agent process exited; relaunch it before sending another message", nil)
	case errors.Is(err, sessionmanager.ErrAgentNotExited):
		return apierr.Conflict("AGENT_NOT_EXITED",
			"The agent is still running; only exited agents can be resumed", nil)
	case errors.Is(err, sessionmanager.ErrSessionOpenElsewhere):
		return apierr.Conflict("SESSION_OPEN_ELSEWHERE", sessionmanager.ErrSessionOpenElsewhere.Error(), nil)
	case errors.Is(err, sessionmanager.ErrResumeInProgress):
		return apierr.Conflict("AGENT_RESUME_IN_PROGRESS",
			"The agent is already being resumed", nil)
	case errors.Is(err, sessionmanager.ErrAgentExitInProgress):
		return apierr.Conflict("AGENT_EXIT_IN_PROGRESS",
			"The agent is already exiting", nil)
	case errors.Is(err, sessionmanager.ErrOperationInProgress):
		return apierr.Conflict("SESSION_OPERATION_IN_PROGRESS", "Another operation is already running on this session", nil)
	case errors.Is(err, sessionmanager.ErrInterfaceTransitionInProgress):
		return apierr.Conflict("INTERFACE_TRANSITION_IN_PROGRESS",
			"This session is already switching interfaces", nil)
	case errors.Is(err, sessionmanager.ErrInterfaceHandoffUnsupported):
		return apierr.Conflict("INTERFACE_HANDOFF_UNSUPPORTED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrNativeConversationMissing):
		return apierr.Conflict("NATIVE_SESSION_MISSING",
			"The agent has not exposed a native conversation that can resume in the other interface", nil)
	case errors.Is(err, sessionmanager.ErrNativeConversationUnverified):
		return apierr.Conflict("NATIVE_SESSION_UNVERIFIED",
			"The current terminal launch has not confirmed that it owns the stored native conversation yet", nil)
	case errors.Is(err, sessionmanager.ErrInterfaceWorkspaceUnavailable):
		return apierr.Conflict("WORKSPACE_UNAVAILABLE",
			"The session's workspace was never set up; retry its start before switching interfaces", nil)
	case errors.Is(err, sessionmanager.ErrInterfaceTransitionNotCancellable):
		return apierr.Conflict("INTERFACE_TRANSITION_NOT_CANCELLABLE",
			"The source controller has already stopped; Orchestrator must finish or recover the switch", nil)
	case errors.Is(err, sessionmanager.ErrInterfaceTransitionNoticeNotAcknowledgeable):
		return apierr.Conflict("INTERFACE_TRANSITION_NOTICE_NOT_ACKNOWLEDGEABLE",
			"This interface switch has no failure or recovery notice to acknowledge", nil)
	case errors.Is(err, sessionmanager.ErrInterfaceProviderHistoryRecoveryUnavailable):
		return apierr.Conflict("PROVIDER_HISTORY_RECOVERY_UNAVAILABLE",
			"Provider history can be used only after Orchestrator identifies a legacy text-only mismatch", nil)
	case errors.Is(err, ports.ErrCloudSandboxRemoved):
		return apierr.Conflict("CLOUD_SANDBOX_REMOVED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrOrchestratorChatOnly):
		return apierr.Conflict("ORCHESTRATOR_CHAT_ONLY", "An orchestrator runs in Chat only; its workers can switch to a terminal", nil)
	case errors.Is(err, sessionmanager.ErrSubagentInvalid):
		return apierr.Invalid("SUBAGENT_INVALID", strings.TrimPrefix(err.Error(), "spawn: "), nil)
	case errors.Is(err, sessionmanager.ErrInterfaceAlreadySelected):
		return apierr.Conflict("INTERFACE_ALREADY_SELECTED",
			"The session is already using the requested interface", nil)
	case errors.Is(err, sessionmanager.ErrInterfaceTransitionNotFound):
		return apierr.NotFound("INTERFACE_TRANSITION_NOT_FOUND", "Interface switch not found")
	case errors.Is(err, sessionmanager.ErrAwaitingDecision):
		return apierr.Conflict("SESSION_AWAITING_DECISION",
			"Session is paused on a permission decision; answer it in the session terminal first", nil)
	case errors.Is(err, sessionmanager.ErrComposerBusy):
		return apierr.Conflict("SESSION_COMPOSER_BUSY",
			"Session composer has an unsent draft; retry after the draft is submitted or cleared", nil)
	case errors.Is(err, sessionmanager.ErrStartupPending):
		return apierr.Conflict("SESSION_STARTUP_PENDING",
			"Session agent is still starting; retry after the agent prompt is ready", nil)
	case errors.Is(err, sessionmanager.ErrIncompleteHandle):
		return apierr.Conflict("SESSION_INCOMPLETE_HANDLE", "Session is missing runtime or workspace handles", nil)
	case errors.Is(err, sessionmanager.ErrNotResumable):
		return apierr.Conflict("SESSION_NOT_RESUMABLE",
			"This session has no saved agent session or prompt to resume from", nil)
	case errors.Is(err, sessionmanager.ErrProjectNotResolvable):
		return apierr.Invalid("PROJECT_NOT_RESOLVABLE", "Project is not registered or has no repo. Register it with `ao project add`", nil)
	case errors.Is(err, sessionmanager.ErrUnknownHarness):
		return apierr.Invalid("UNKNOWN_HARNESS", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrMissingHarness):
		return apierr.Invalid("AGENT_REQUIRED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrArtifactOutputUnavailable):
		return apierr.Invalid("ARTIFACT_OUTPUT_UNAVAILABLE", "Artifact output needs a daemon data directory to hold the session's artifacts", nil)
	case errors.Is(err, sessionmanager.ErrHarnessInstallActive):
		return apierr.Conflict("HARNESS_INSTALL_ACTIVE", "The selected harness is currently being installed", nil)
	case errors.Is(err, sessionmanager.ErrUnsupportedModel):
		return apierr.Invalid("UNSUPPORTED_MODEL", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrSpawnPermissionExceedsPolicy):
		return apierr.Invalid("SPAWN_PERMISSION_EXCEEDS_POLICY", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrTerminalUnsupported):
		return apierr.Invalid("TERMINAL_UNSUPPORTED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrTargetAgentUnauthorized):
		return apierr.Invalid("TARGET_AGENT_UNAUTHORIZED",
			"The target agent is not authenticated; authenticate it before switching", nil)
	case errors.Is(err, sessionmanager.ErrDeliveryUnconfirmed):
		return apierr.Conflict("SESSION_DELIVERY_UNCONFIRMED",
			"Message was written to the terminal but the agent did not start a turn; prompt may be unsubmitted", nil)
	case errors.Is(err, sessionmanager.ErrBaseBranchUnsupported):
		return apierr.Invalid("BASE_BRANCH_UNSUPPORTED", "Base branches need a repository project", nil)
	case errors.Is(err, sessionmanager.ErrScratchBranchUnsupported):
		return apierr.Invalid("SCRATCH_BRANCH_UNSUPPORTED", err.Error(), nil)
	case errors.Is(err, ports.ErrWorkspaceBranchCheckedOutElsewhere):
		return apierr.Conflict("BRANCH_CHECKED_OUT_ELSEWHERE", err.Error(), nil)
	case errors.Is(err, ports.ErrWorkspaceBranchAlreadyExists):
		return apierr.Conflict("BRANCH_ALREADY_EXISTS", "Choose a branch name that does not already exist locally or on a remote", nil)
	case errors.Is(err, ports.ErrWorkspaceDefaultBranchUnresolved):
		return apierr.Invalid("DEFAULT_BRANCH_UNRESOLVED", err.Error(), nil)
	case errors.Is(err, ports.ErrWorkspaceBranchNotFetched):
		return apierr.Invalid("BRANCH_NOT_FETCHED", err.Error(), nil)
	case errors.Is(err, ports.ErrWorkspaceBranchInvalid):
		return apierr.Invalid("INVALID_BRANCH", err.Error(), nil)
	case errors.Is(err, ports.ErrAgentBinaryNotFound):
		return apierr.Invalid("AGENT_BINARY_NOT_FOUND", err.Error(), nil)
	case errors.Is(err, ports.ErrRuntimeCommandLineTooLong):
		return apierr.Invalid("WINDOWS_COMMAND_LINE_TOO_LONG",
			"The agent launch command exceeds the Windows size limit. Shorten the task or project instructions.", nil)
	case errors.Is(err, ports.ErrChatPermissionModeUnsupported):
		return apierr.Invalid("CHAT_PERMISSION_MODE_UNSUPPORTED", err.Error(), nil)
	case errors.Is(err, ports.ErrChatUnsupported):
		var capabilityErr *ports.ChatCapabilityError
		if errors.As(err, &capabilityErr) {
			missing := make([]string, 0, len(capabilityErr.Missing))
			for _, capability := range capabilityErr.Missing {
				missing = append(missing, string(capability))
			}
			allowed := make([]string, 0, len(capabilityErr.AllowedPermissionModes))
			for _, mode := range capabilityErr.AllowedPermissionModes {
				allowed = append(allowed, string(mode))
			}
			return apierr.Conflict("SESSION_MODE_UNSUPPORTED", err.Error(), map[string]any{
				"missingCapabilities":  missing,
				"allowedApprovalModes": allowed,
			})
		}
		return apierr.Conflict("SESSION_MODE_UNSUPPORTED", err.Error(), nil)
	case errors.As(err, &relaunchErr) && errors.Is(err, ports.ErrChatAuthRequired):
		return apierr.Conflict("CHAT_AUTH_REQUIRED", "The agent is installed but not authenticated", nil)
	case errors.As(err, &relaunchErr) && errors.Is(err, ports.ErrAgentAuthRequired):
		return apierr.Conflict("AGENT_AUTH_REQUIRED", "The agent is installed but its credential was rejected", nil)
	case errors.Is(err, ports.ErrChatRecoveryInconclusive):
		// Checked before the envelope's transient mapping: a recovery that cannot
		// safely take over a still-running provider fails the same way on every
		// retry, often with a deadline in the chain, so it is not "momentarily
		// unavailable".
		return apierr.Conflict("CHAT_RECOVERY_INCONCLUSIVE",
			"Orchestrator could not safely reconnect to the session's still-running chat process: "+err.Error(), nil)
	case errors.As(err, &tooOldErr):
		return apierr.Conflict(ChatAgentUpdateRequiredCode, tooOldErr.Error(), ChatAgentUpdateRequiredDetails(tooOldErr))
	case errors.As(err, &openCodeHistoryErr):
		return apierr.Conflict("OPENCODE_HISTORY_NOT_MOVED", openCodeHistoryErr.Error(), nil)
	case errors.Is(err, ports.ErrChatDriverUnavailable):
		return apierr.Conflict("CHAT_DRIVER_UNAVAILABLE", err.Error(), nil)
	case errors.Is(err, ports.ErrChatDriverIncompatible):
		return apierr.Conflict("CHAT_DRIVER_INCOMPATIBLE", err.Error(), nil)
	case errors.Is(err, ports.ErrChatAuthRequired):
		return apierr.Conflict("CHAT_AUTH_REQUIRED", "The agent is installed but not authenticated", nil)
	case errors.Is(err, ports.ErrChatProviderSessionLost):
		return apierr.Conflict("CHAT_PROVIDER_SESSION_LOST",
			"The agent's process lost this conversation and was stopped. Resume the agent to continue; your history is kept.", nil)
	case errors.Is(err, ports.ErrChatUsageLimited):
		return apierr.Conflict("CHAT_USAGE_LIMITED",
			"The agent's account reached its usage limit. Move the session to another account, or resume it after the limit resets.", nil)
	case errors.Is(err, ports.ErrChatResumeFailed):
		if errors.Is(err, context.DeadlineExceeded) {
			return apierr.Conflict("CHAT_RESUME_FAILED",
				"The agent timed out while resuming. Your Orchestrator history is still available.", nil)
		}
		return apierr.Conflict("CHAT_RESUME_FAILED",
			"The agent could not resume its saved conversation. Your Orchestrator history is still available.", nil)
	case errors.Is(err, ports.ErrAgentAuthRequired):
		return apierr.Conflict("AGENT_AUTH_REQUIRED", "The agent is installed but its credential was rejected", nil)
	case errors.Is(err, ports.ErrUnsupportedEffort):
		return apierr.Invalid("UNSUPPORTED_EFFORT", err.Error(), nil)
	case errors.Is(err, ports.ErrStandingInstructionsUnsupported):
		return apierr.Invalid("STANDING_INSTRUCTIONS_UNSUPPORTED",
			"This agent has no private channel for Orchestrator's standing instructions, so Orchestrator will not start it.", nil)
	case errors.Is(err, ports.ErrModelCapabilitiesUnavailable):
		return apierr.Invalid("MODEL_CAPABILITIES_UNAVAILABLE", err.Error(), nil)
	case errors.Is(err, ports.ErrWorkspaceLocked):
		return apierr.Conflict("WORKSPACE_LOCKED", err.Error(), nil)
	case errors.Is(err, ports.ErrWorkspacePathOccupied):
		return apierr.Conflict("WORKSPACE_PATH_OCCUPIED", err.Error(), nil)
	case errors.Is(err, ports.ErrWorkspaceNotARepo):
		return projectNotARepoError(err)
	case errors.Is(err, sessionmanager.ErrCleanupScript):
		return apierr.Conflict("WORKSPACE_CLEANUP_FAILED", "Workspace cleanup script failed; the worktree was preserved. Fix the script and retry cleanup.", nil)
	case errors.Is(err, context.DeadlineExceeded):
		return err
	case errors.As(err, &importRefusedErr):
		// An import refused for a reason the user can fix, such as an agent
		// CLI that changed between import and first open; the adapter's fixed
		// message says what to do.
		return apierr.Conflict("SESSION_IMPORT_RESUME_FAILED", importRefusedErr.Message, nil)
	case errors.As(err, &relaunchErr):
		return apierr.Conflict("AGENT_RESUME_FAILED",
			"Orchestrator could not relaunch the agent (step: "+relaunchErr.Step+"). Check the daemon log for details.",
			map[string]any{"step": relaunchErr.Step})
	default:
		return err
	}
}

// ChatAgentUpdateRequiredCode is the API code for an agent too old for Chat.
const ChatAgentUpdateRequiredCode = "CHAT_AGENT_UPDATE_REQUIRED"

// ChatAgentUpdateRequiredDetails tells a client which agent to update and to
// which version, so it can offer the update itself.
func ChatAgentUpdateRequiredDetails(err *ports.ChatAgentVersionError) map[string]any {
	details := map[string]any{
		"agent":          string(err.Harness),
		"product":        err.Product,
		"minimumVersion": err.Minimum,
	}
	if err.Installed != "" {
		details["installedVersion"] = err.Installed
	}
	if err.UpdateCommand != "" {
		details["updateCommand"] = err.UpdateCommand
	}
	return details
}

// projectNotARepoError turns git's raw "not a git repository" exit 128 for a
// registered project folder (for example a project or workspace root whose .git
// was deleted) into an actionable error that names the folder and how to
// recover. The text is shared with asynchronous chat start failures.
func projectNotARepoError(err error) error {
	message, path, fix, _ := sessionmanager.ProjectNotARepoGuidance(err)
	details := map[string]any{"suggestedFix": fix}
	if path != "" {
		details["path"] = path
	}
	return apierr.Invalid("PROJECT_NOT_A_REPO", message, details)
}

// toSpawnAPIError maps spawn failures to structured API errors so telemetry and
// clients never land in the unclassified internal bucket when a stage sentinel
// is present. Known inner sentinels (branch state, agent binary, chat
// preflight) still win via toAPIError. Already-mapped *apierr.Error values are
// returned as-is so emitSpawnFailed can classify raw or pre-mapped errors.
func toSpawnAPIError(err error) error {
	return withAPICause(mapSpawnError(err), err)
}

func mapSpawnError(err error) error {
	if err == nil {
		return nil
	}
	// A stage killed by the spawn's expired budget is a timeout, whatever the
	// stage returned (sessionmanager.RelabelSpawnTimeout).
	var timedOut *sessionmanager.SpawnTimeoutError
	if errors.As(err, &timedOut) {
		return apierr.Conflict("SPAWN_TIMEOUT", "Session spawn timed out before the agent could start", nil)
	}
	var already *apierr.Error
	if errors.As(err, &already) {
		return already
	}
	if mapped := toAPIError(err); errors.As(mapped, new(*apierr.Error)) {
		return mapped
	}
	// A failed Setup step already explains itself; the spawn stage prefix is noise.
	var setupErr *sessionmanager.SetupStepError
	if errors.As(err, &setupErr) {
		return apierr.Conflict("WORKSPACE_PROVISION_FAILED", setupErr.Error(), nil)
	}
	switch {
	case errors.Is(err, sessionmanager.ErrClientRequestConflict):
		return apierr.Conflict("CLIENT_REQUEST_CONFLICT", "clientRequestId belongs to a different task", nil)
	case errors.Is(err, sessionmanager.ErrClientRequestIncomplete):
		return apierr.Conflict("CLIENT_REQUEST_INCOMPLETE", "This task is still starting or its prior launch did not finish; check the session before trying again", nil)
	case errors.Is(err, context.DeadlineExceeded):
		return apierr.Conflict("SPAWN_TIMEOUT", "Session spawn timed out before the agent could start", nil)
	case errors.Is(err, context.Canceled):
		return apierr.Conflict("SPAWN_CANCELLED", "Session spawn was cancelled", nil)
	case errors.Is(err, sessionmanager.ErrSpawnPrompt):
		return apierr.Internal("SPAWN_PROMPT_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnCreate):
		return apierr.Internal("SPAWN_CREATE_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnSystemPrompt):
		return apierr.Internal("SPAWN_SYSTEM_PROMPT_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrWorkspaceCreate):
		return apierr.Conflict("WORKSPACE_CREATE_FAILED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrWorkspaceProvision):
		return apierr.Conflict("WORKSPACE_PROVISION_FAILED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrSpawnAttachments):
		return apierr.Invalid("SPAWN_ATTACHMENTS_FAILED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrSpawnBrowser):
		return apierr.Internal("SPAWN_BROWSER_CAPABILITY_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnPrepare):
		return apierr.Internal("SPAWN_PREPARE_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnPromptDelivery):
		return apierr.Internal("SPAWN_PROMPT_DELIVERY_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnLaunchCommand):
		return apierr.Internal("SPAWN_LAUNCH_COMMAND_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnSupervisor):
		return apierr.Internal("SPAWN_SUPERVISOR_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnPrepareLaunch):
		return apierr.Internal("SPAWN_PREPARE_LAUNCH_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrRuntimeCreate):
		return apierr.Internal("RUNTIME_CREATE_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnCommit):
		return apierr.Internal("SPAWN_COMMIT_FAILED", err.Error())
	case errors.Is(err, sessionmanager.ErrSpawnDeliverPrompt):
		return apierr.Conflict("SPAWN_DELIVER_PROMPT_FAILED", err.Error(), nil)
	case errors.Is(err, sessionmanager.ErrChatController):
		return apierr.Conflict("CHAT_CONTROLLER_FAILED", err.Error(), nil)
	default:
		return apierr.Internal("SPAWN_INTERNAL", err.Error())
	}
}

func (s *Service) replayClientRequest(ctx context.Context, id, hash string) (domain.SessionRecord, bool, error) {
	if id == "" || s.store == nil {
		return domain.SessionRecord{}, false, nil
	}
	rec, found, err := s.store.GetSessionByClientRequestID(ctx, id)
	if err != nil || !found {
		return rec, found, err
	}
	if rec.ClientRequestHash != hash {
		return domain.SessionRecord{}, false, toSpawnAPIError(sessionmanager.ErrClientRequestConflict)
	}
	if !rec.ClientRequestCommitted {
		return domain.SessionRecord{}, false, toSpawnAPIError(sessionmanager.ErrClientRequestIncomplete)
	}
	return rec, true, nil
}

func (s *Service) toSession(ctx context.Context, rec domain.SessionRecord) (domain.Session, error) {
	prs, err := s.store.ListPRFactsForSession(ctx, rec.ID)
	if err != nil {
		return domain.Session{}, errors.Errorf("pr facts %s: %w", rec.ID, err)
	}
	runs, err := s.currentHeadReviewRuns(ctx, rec, prs)
	if err != nil {
		return domain.Session{}, err
	}
	var cleanup domain.SessionCleanupRecord
	if rec.IsTerminated {
		facts, found, err := s.store.GetSessionCleanupFacts(ctx, rec.ID)
		if err != nil {
			return domain.Session{}, errors.Errorf("get workspace cleanup facts: %w", err)
		}
		cleanup = currentWorkspaceCleanup(rec, facts, found)
	}
	interrupted, err := s.store.ListInterruptedSessions(ctx, []domain.SessionID{rec.ID})
	if err != nil {
		return domain.Session{}, errors.Errorf("interrupted turn %s: %w", rec.ID, err)
	}
	claims, err := s.store.ListReportClaims(ctx, []domain.SessionID{rec.ID})
	if err != nil {
		return domain.Session{}, errors.Errorf("latest report claim %s: %w", rec.ID, err)
	}
	artifacts, err := s.store.ListSessionArtifactsForSessions(ctx, []domain.SessionID{rec.ID})
	if err != nil {
		return domain.Session{}, errors.Errorf("list session artifacts %s: %w", rec.ID, err)
	}
	sess, err := s.toSessionWithFacts(ctx, rec, prs, runs, interrupted[rec.ID], claims[rec.ID], artifacts[rec.ID], cleanup, s.activityOverlay(ctx, []domain.SessionRecord{rec}))
	if err != nil {
		return domain.Session{}, err
	}
	sess.TerminalTitle = presentedTerminalTitle(rec, s.storedTerminalTitles(ctx, []domain.SessionID{rec.ID})[rec.ID])
	sess.LastTurnError = s.failedLatestTurns(ctx, []domain.SessionRecord{rec})[rec.ID]
	return sess, nil
}

type liveSubagentLister interface {
	ListLiveSubagents(ctx context.Context) ([]domain.LiveSubagent, error)
}

// activityOverlay maps sessions to the state shown over their recorded one:
// waiting for a chat with an open approval or question, whatever its agent does
// meanwhile, and otherwise the state of its working subagents. Message delivery,
// nudges and notifications read the recorded state.
func (s *Service) activityOverlay(ctx context.Context, records []domain.SessionRecord) map[domain.SessionID]domain.ActivityState {
	rows := s.liveSubagents(ctx)
	parents := make(map[domain.SessionID]domain.SessionID, len(rows))
	ids := make([]domain.SessionID, 0, len(rows))
	for _, row := range rows {
		parents[row.ID] = row.ParentSessionID
		ids = append(ids, row.ID)
	}
	var own []domain.SessionID
	for _, rec := range records {
		if !rec.IsTerminated && domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat && canAwaitUser(rec.Activity.State) {
			own = append(own, rec.ID)
		}
	}
	awaiting := s.sessionsAwaitingUser(ctx, append(ids, own...))
	out := make(map[domain.SessionID]domain.ActivityState)
	for _, id := range own {
		if awaiting[id] {
			out[id] = domain.ActivityWaitingInput
		}
	}
	for _, row := range rows {
		state := row.Activity
		if awaiting[row.ID] && canAwaitUser(state) {
			state = domain.ActivityWaitingInput
		}
		switch provision := row.ProvisionState.WithDefault(); {
		case provision.IsProvisioning():
			state = domain.ActivityActive
		case provision != domain.SessionProvisionReady || (state != domain.ActivityActive && !state.NeedsInput()):
			continue
		}
		for id := row.ParentSessionID; id != ""; id = parents[id] {
			if !out[id].NeedsInput() {
				out[id] = state
			}
		}
	}
	return out
}

func (s *Service) liveSubagents(ctx context.Context) []domain.LiveSubagent {
	lister, ok := s.store.(liveSubagentLister)
	if !ok {
		return nil
	}
	rows, err := lister.ListLiveSubagents(ctx)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("list live subagents", "err", err)
		}
		return nil
	}
	return rows
}

// canAwaitUser reports a recorded state that an open approval or question overrides.
func canAwaitUser(state domain.ActivityState) bool {
	return state == domain.ActivityActive || state == domain.ActivityIdle
}

func withActivityOverlay(rec domain.SessionRecord, overlay map[domain.SessionID]domain.ActivityState) domain.SessionRecord {
	state := overlay[rec.ID]
	if !rec.IsTerminated && state != "" && (rec.Activity.State == domain.ActivityIdle ||
		(rec.Activity.State == domain.ActivityActive && state.NeedsInput())) {
		rec.Activity.State = state
	}
	return rec
}

// awaitingUserLister is the optional store read behind activityOverlay.
type awaitingUserLister interface {
	ListSessionsAwaitingUser(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]bool, error)
}

func (s *Service) sessionsAwaitingUser(ctx context.Context, ids []domain.SessionID) map[domain.SessionID]bool {
	lister, ok := s.store.(awaitingUserLister)
	if !ok || len(ids) == 0 {
		return nil
	}
	awaiting, err := lister.ListSessionsAwaitingUser(ctx, ids)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("list sessions awaiting the user", "err", err)
		}
		return nil
	}
	return awaiting
}

// failedLatestTurnLister is the optional store read behind LastTurnError.
type failedLatestTurnLister interface {
	ListFailedLatestTurns(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error)
}

// failedLatestTurns maps each session whose latest Chat turn failed to that
// turn's error. Like the terminal title it only annotates the read model, so a
// failed read leaves the field empty instead of failing the board.
func (s *Service) failedLatestTurns(ctx context.Context, records []domain.SessionRecord) map[domain.SessionID]string {
	ids := make([]domain.SessionID, 0, len(records))
	for _, rec := range records {
		if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
			ids = append(ids, rec.ID)
		}
	}
	lister, ok := s.store.(failedLatestTurnLister)
	if !ok || len(ids) == 0 {
		return nil
	}
	rows, err := lister.ListFailedLatestTurns(ctx, ids)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("list failed latest turns", "err", err)
		}
		return nil
	}
	for id, message := range rows {
		if strings.TrimSpace(message) == "" {
			rows[id] = "the agent's turn failed without an error message"
		}
	}
	return rows
}

// storedTerminalTitles is cosmetic: a failed read falls back to existing labels
// instead of failing the board.
func (s *Service) storedTerminalTitles(ctx context.Context, ids []domain.SessionID) map[domain.SessionID]string {
	if s.terminalTitles == nil {
		return nil
	}
	titles, err := s.terminalTitles.ListSessionTerminalTitles(ctx, ids)
	if err != nil && s.logger != nil {
		s.logger.Warn("list terminal titles failed", "err", err)
	}
	return titles
}

// presentedTerminalTitle applies the label precedence: an explicit name wins,
// then a meaningful program title. The orchestrator keeps its fixed identity.
func presentedTerminalTitle(rec domain.SessionRecord, stored string) string {
	if rec.DisplayNameExplicit || rec.Kind == domain.KindOrchestrator || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeTUI {
		return ""
	}
	return domain.MeaningfulTerminalTitle(stored, rec.Metadata.WorkspacePath)
}

// currentWorkspaceCleanup is the teardown recorded for an archived session,
// provided the facts row belongs to its current cleanup generation.
func currentWorkspaceCleanup(rec domain.SessionRecord, facts domain.SessionCleanupRecord, found bool) domain.SessionCleanupRecord {
	if found && facts.SessionGeneration == rec.CleanupGeneration {
		return facts
	}
	return domain.SessionCleanupRecord{}
}

// currentHeadReviewRuns reads the session's AO review passes for both Kanban
// and the effective review decision. Only sessions without PRs skip the query.
func (s *Service) currentHeadReviewRuns(ctx context.Context, rec domain.SessionRecord, prs []domain.PRFacts) ([]domain.CurrentHeadReviewRun, error) {
	if len(prs) == 0 {
		return nil, nil
	}
	runs, err := s.store.ListCurrentHeadReviewRunsForSession(ctx, rec.ID)
	if err != nil {
		return nil, errors.Errorf("review runs %s: %w", rec.ID, err)
	}
	return runs, nil
}

// now tolerates a zero-value Service (tests construct the struct literally
// without going through New, which is where clock gets its default).
func (s *Service) now() time.Time {
	if s.clock == nil {
		return time.Now().UTC()
	}
	return s.clock().UTC()
}

// harnessSignals tolerates a zero-value Service the same way now does. Without
// an injected capability predicate the service cannot tell a broken pipeline
// from a hook-less harness, so it never claims no_signal.
func (s *Service) harnessSignals(h domain.AgentHarness) bool {
	if s.signalCapable == nil {
		return false
	}
	return s.signalCapable(h)
}
