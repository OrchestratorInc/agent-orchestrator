// Package review holds the core code-review logic: triggering a reviewer over a
// worker's worktree, recording review runs, and accepting submitted results.
//
// It is independent of any transport. The daemon's HTTP service
// (internal/service/review) is a thin boundary over this engine today, and the
// same engine can back an in-process CLI trigger later without going through the
// API. Transport-specific concerns (DTOs, error→status mapping) stay in the
// service/controller layers; the orchestration and run-id generation live here.
package review

import (
	stdctx "context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	kiroagent "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/kiro"
	"github.com/aoagents/agent-orchestrator/backend/internal/box"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ErrInvalid and ErrNotFound let the transport layer map failures to 422/404.
// ErrConflict marks a trigger the caller asked to reject rather than reuse; the
// two specific conflicts wrap it so the transport can name which one occurred.
var (
	ErrInvalid  = errors.New("review: invalid input")
	ErrNotFound = errors.New("review: not found")
	ErrConflict = errors.New("review: conflict")

	ErrReviewAlreadyRunning = errors.Errorf("%w: review already running", ErrConflict)
	ErrHeadAlreadyReviewed  = errors.Errorf("%w: head already reviewed", ErrConflict)
	// ErrPROwnedElsewhere means a named PR belongs to another active session,
	// which a review trigger never takes over.
	ErrPROwnedElsewhere = errors.Errorf("%w: pull request owned by another session", ErrConflict)
	// ErrHarnessInstallActive means the reviewer's harness is being installed,
	// updated or removed, so a reviewer cannot start on it now.
	ErrHarnessInstallActive = errors.Errorf("%w: reviewer harness is being updated", ErrConflict)
)

// HarnessUseGate keeps reviewer launches from racing a harness update. The
// release must be called once the reviewer's handle is recorded, so an update
// that starts afterwards sees the reviewer as live.
type HarnessUseGate interface {
	TryBeginHarnessUse(harness domain.AgentHarness) (release func(), ok bool)
}

// Store is the persistence surface the engine needs. *sqlite.Store satisfies it
// in production; tests use a fake.
type Store interface {
	UpsertReview(ctx stdctx.Context, r domain.Review) error
	ArchiveReviewsBySession(ctx stdctx.Context, workerID domain.SessionID, now time.Time) error
	SetReviewInterfaceMode(ctx stdctx.Context, id string, mode domain.ReviewerInterfaceMode, updatedAt time.Time) (bool, error)
	RestoreReviewLaunchState(ctx stdctx.Context, review domain.Review, now time.Time) (bool, error)
	SettleReviewChatWork(ctx stdctx.Context, reviewID string, now time.Time) error
	SetSessionReviewerConfig(ctx stdctx.Context, id domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig, updatedAt time.Time) (bool, error)
	GetReviewBySession(ctx stdctx.Context, id domain.SessionID) (domain.Review, bool, error)
	ClearReviewerHandle(ctx stdctx.Context, id domain.SessionID) error
	GetReviewBySessionAndHarness(ctx stdctx.Context, id domain.SessionID, harness domain.ReviewerHarness) (domain.Review, bool, error)
	ListReviewsBySession(ctx stdctx.Context, id domain.SessionID) ([]domain.Review, error)
	ClearReviewerHandleByHarness(ctx stdctx.Context, id domain.SessionID, harness domain.ReviewerHarness) error
	InsertReviewRun(ctx stdctx.Context, r domain.ReviewRun) error
	// TransitionReviewRun is the one guarded write of a run's state: it moves
	// the run only while it is still in one of from, and reports false when
	// another actor already moved it.
	TransitionReviewRun(ctx stdctx.Context, id string, from []domain.ReviewRunStatus, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) (bool, error)
	// TransitionReviewRunsBySession is the bulk form over one worker's runs; a
	// nil harness matches every reviewer.
	TransitionReviewRunsBySession(ctx stdctx.Context, sessionID domain.SessionID, harness *domain.ReviewerHarness, from []domain.ReviewRunStatus, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) ([]string, error)
	// TransitionReviewRunsForOlderSHA is the bulk form over one PR's runs
	// against any head other than targetSHA.
	TransitionReviewRunsForOlderSHA(ctx stdctx.Context, sessionID domain.SessionID, prURL, targetSHA string, from []domain.ReviewRunStatus, to domain.ReviewRunStatus, patch domain.ReviewRunPatch) ([]string, error)
	MarkReviewRunsFirstActivity(ctx stdctx.Context, reviewID, launchID string, at time.Time) (int64, error)
	UpdateReviewAgentSessionID(ctx stdctx.Context, id, agentSessionID string) (bool, error)
	GetReviewRun(ctx stdctx.Context, id string) (domain.ReviewRun, bool, error)
	GetReviewRunBySessionPRAndSHA(ctx stdctx.Context, id domain.SessionID, prURL, targetSHA string) (domain.ReviewRun, bool, error)
	GetReviewRunBySessionPRSHAAndHarness(ctx stdctx.Context, id domain.SessionID, prURL, targetSHA string, harness domain.ReviewerHarness) (domain.ReviewRun, bool, error)
	ListReviewRunsBySession(ctx stdctx.Context, id domain.SessionID) ([]domain.ReviewRun, error)
	ListActiveReviewRunsBySession(ctx stdctx.Context, id domain.SessionID) ([]domain.ReviewRun, error)
	ListActiveReviewRuns(ctx stdctx.Context) ([]domain.ReviewRun, error)
	ListRecoverableChatReviews(ctx stdctx.Context) ([]domain.Review, error)
	RecordReviewChatControllerError(ctx stdctx.Context, id, message string, now time.Time) (bool, error)
}

// Sessions resolves the worker session under review.
type Sessions interface {
	GetSession(ctx stdctx.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
}

// PRs resolves the PR a worker owns.
type PRs interface {
	ListPRsBySession(ctx stdctx.Context, id domain.SessionID) ([]domain.PullRequest, error)
}

// Projects resolves the per-project reviewer config.
type Projects interface {
	GetProject(ctx stdctx.Context, id string) (domain.ProjectRecord, bool, error)
}

// ProjectRuleFiles reads a file from a registered project's trusted default branch,
// rejecting a file larger than maxBytes before loading it.
type ProjectRuleFiles interface {
	ReadDefaultBranchFile(ctx stdctx.Context, repo, branch, path string, maxBytes int) (string, error)
}

// Deps wires the engine.
type Deps struct {
	// HarnessUse, when set, is held across each reviewer launch.
	HarnessUse HarnessUseGate
	Store      Store
	Sessions   Sessions
	PRs        PRs
	Projects   Projects
	RuleFiles  ProjectRuleFiles
	Launcher   Launcher

	// InstalledReviewer is the reviewer that runs for a harness; saved marks a stored choice no review has started from.
	InstalledReviewer func(ctx stdctx.Context, harness domain.ReviewerHarness, saved bool) domain.ReviewerHarness
	// ChatRecoveryDone gates operations that could mistake a recovering reviewer for an exited one.
	ChatRecoveryDone <-chan struct{}
	// RunLifecycle sets the review runs' time limits; zero fields take
	// DefaultRunLifecycleConfig's values.
	RunLifecycle RunLifecycleConfig
	// AwaitBootPass reserves runs a previous daemon left active for the
	// runtime reaper's boot pass: until it has settled them, normal evaluation
	// (hooks, List, Trigger) leaves them alone so their reviewers are reaped.
	// The daemon sets it; engines without a reaper leave it off.
	AwaitBootPass bool

	// Clock and NewID are injectable for deterministic tests.
	Clock func() time.Time
	NewID func() string
}

// Engine is the core code-review engine.
type Engine struct {
	harnessUse HarnessUseGate
	store      Store
	sessions   Sessions
	prs        PRs
	projects   Projects
	ruleFiles  ProjectRuleFiles
	launcher   Launcher
	installed  func(ctx stdctx.Context, harness domain.ReviewerHarness, saved bool) domain.ReviewerHarness
	clock      func() time.Time
	newID      func() string

	chatRecoveryDone <-chan struct{}

	// triggerMu guards triggerLocks; triggerLocks holds one mutex per worker
	// session so concurrent Trigger calls for the same worker serialise (see
	// lockWorker). Distinct workers never contend.
	triggerMu    sync.Mutex
	triggerLocks map[domain.SessionID]*sync.Mutex

	// cancelMu guards cancelGens, a per-worker count of Cancel calls. Cancel
	// does not wait for the trigger lock, so a multi-reviewer trigger compares
	// this count after each reviewer to learn that a cancel landed mid-fan-out.
	cancelMu   sync.Mutex
	cancelGens map[domain.SessionID]uint64

	runs runLifecycleState
}

// cancelGen returns how many times Cancel has started for the worker.
func (e *Engine) cancelGen(id domain.SessionID) uint64 {
	e.cancelMu.Lock()
	defer e.cancelMu.Unlock()
	return e.cancelGens[id]
}

// noteCancel records that Cancel started for the worker.
func (e *Engine) noteCancel(id domain.SessionID) {
	e.cancelMu.Lock()
	defer e.cancelMu.Unlock()
	if e.cancelGens == nil {
		e.cancelGens = make(map[domain.SessionID]uint64)
	}
	e.cancelGens[id]++
}

const autoReviewFailedRetryLimit = domain.AutoReviewFailedRetryLimit

// New wires an Engine from its dependencies, defaulting the clock and id source.
func New(d Deps) *Engine {
	clock := d.Clock
	if clock == nil {
		clock = func() time.Time { return time.Now().UTC() }
	}
	newID := d.NewID
	if newID == nil {
		newID = uuid.NewString
	}
	e := &Engine{
		store:        d.Store,
		harnessUse:   d.HarnessUse,
		sessions:     d.Sessions,
		prs:          d.PRs,
		projects:     d.Projects,
		ruleFiles:    d.RuleFiles,
		launcher:     d.Launcher,
		installed:    d.InstalledReviewer,
		clock:        clock,
		newID:        newID,
		triggerLocks: make(map[domain.SessionID]*sync.Mutex),

		chatRecoveryDone: d.ChatRecoveryDone,
		runs:             newRunLifecycleState(d.RunLifecycle, clock(), d.AwaitBootPass),
	}
	if reporter, ok := d.Launcher.(deliveryFailureReporter); ok {
		reporter.OnDeliveryFailure(e.failUndeliveredRuns)
	}
	return e
}

// lockWorker serialises Trigger calls for a single worker session and returns
// the unlock func. Without it, two concurrent triggers for the same worker can
// both pass the per-commit idempotency check and each spawn a reviewer against
// the same deterministic handle, leaving two running runs for one commit (#242).
//
// The per-worker mutex is created on first use and kept for the lifetime of the
// engine; the entry is a single pointer, so the unbounded-by-session-count map
// is a negligible, bounded-in-practice cost.
func (e *Engine) lockWorker(id domain.SessionID) func() {
	mu := e.workerMutex(id)
	mu.Lock()
	return mu.Unlock
}

// tryLockWorker is lockWorker for the reaper-driven run lifecycle, which must not queue
// behind a trigger that is still launching a reviewer.
func (e *Engine) tryLockWorker(id domain.SessionID) (func(), bool) {
	mu := e.workerMutex(id)
	if !mu.TryLock() {
		return nil, false
	}
	return mu.Unlock, true
}

func (e *Engine) workerMutex(id domain.SessionID) *sync.Mutex {
	e.triggerMu.Lock()
	defer e.triggerMu.Unlock()
	mu, ok := e.triggerLocks[id]
	if !ok {
		mu = &sync.Mutex{}
		e.triggerLocks[id] = mu
	}
	return mu
}

// waitForChatRecovery keeps a missing startup controller from being treated as
// proof of exit. Recovery itself bypasses this gate; provider result callbacks
// must also remain available while native conversations reconnect.
func (e *Engine) waitForChatRecovery(ctx stdctx.Context) error {
	if e.chatRecoveryDone == nil {
		return nil
	}
	select {
	case <-e.chatRecoveryDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// TriggerResult is the outcome of a trigger: the (new or existing) run, the live
// reviewer pane's handle so the UI can attach its terminal, and whether a new
// pass was started (false when an existing run for the same commit was reused).
type TriggerResult struct {
	// ReviewerFailures lists configured reviewers that could not start while
	// at least one other reviewer did. Their runs are recorded as failed
	// (never approved); the trigger itself still succeeds.
	ReviewerFailures []ReviewerFailure
	Run              domain.ReviewRun
	ReviewerHandleID string
	Created          bool
	Reviews          []PRReviewState
	Runs             []domain.ReviewRun
	CreatedRuns      []domain.ReviewRun
	ReviewerSurface  domain.ReviewerSurface
	// SkipReason describes an automatic trigger that found no eligible work.
	SkipReason string
}

// SessionReviews is a worker's review state: the live reviewer handle plus its
// recorded passes, newest first.
type SessionReviews struct {
	ReviewerHandleID      string
	ReviewerHarness       domain.ReviewerHarness
	ReviewerActivityState domain.ActivityState
	Runs                  []domain.ReviewRun
	Reviews               []PRReviewState
	ReviewerSurface       domain.ReviewerSurface
	// ActiveReviewers lists every reviewer with a live pane or running pass,
	// selected reviewer first, so clients can open each of several reviewers
	// working on the same worker at once.
	ActiveReviewers []domain.ReviewerSurface
}

// CancelResult is the review state after a reviewer pane cancellation.
type CancelResult struct {
	ReviewerHandleID string
	Reviews          []PRReviewState
	CancelledRuns    []domain.ReviewRun
}

// TerminateResult reports the reviewer pane hard-teardown performed because
// the owning worker session is leaving its live lifecycle.
type TerminateResult struct {
	ReviewerHandleID string
	CancelledRuns    []domain.ReviewRun
}

// RestoreReviewerResult reports an idle reviewer pane restored alongside its
// worker session.
type RestoreReviewerResult struct {
	ReviewerHandleID string
	Restored         bool
}

// TriggerOptions selects the reviewer, its surface, and the same-commit policy
// for one trigger.
type TriggerOptions struct {
	// Harness and Config override the resolved reviewer for this pass only.
	Harness            domain.ReviewerHarness
	Config             domain.AgentConfig
	RequesterSessionID domain.SessionID
	Source             domain.ReviewTriggerSource
	// InterfaceMode chooses Chat or Terminal for the reviewer; empty keeps the
	// reviewer's persisted surface or the adapter default.
	InterfaceMode domain.ReviewerInterfaceMode
	// PRURL restricts the pass to one of the worker's PRs; empty reviews every
	// eligible PR on the session.
	PRURL string
	// RejectReviewedHead turns "nothing new to review" into an error instead of
	// a silent reuse: ErrReviewAlreadyRunning when a pass is already running on
	// a PR head, ErrHeadAlreadyReviewed when every head already has a review.
	RejectReviewedHead bool
	// Rerun reviews every open PR head again even when it already has a review,
	// and lets a different reviewer run alongside one that is still running.
	// The same reviewer is never started twice on one head at the same time:
	// a person's rerun reuses that running pass, an agent's rerun is told so.
	Rerun bool
	// BranchPRLookupFoundNone reports that the caller looked up open PRs from
	// the worker's branch just before this trigger and found none, so a
	// no-PR error may say so.
	BranchPRLookupFoundNone bool
}

// TriggerWithOptions starts reviews for every PR on the worker session that needs review.
// It reuses running/up-to-date runs, retries failed/current changes-requested
// heads, and uses one reviewer pane for every new run in the batch. Automatic
// retries against the same PR head stop after three failed auto-review runs.
//
// An empty override keeps the project's configured reviewer. A known one runs
// this pass under it without editing project config, so picking a reviewer for
// one session cannot change what any other session in the project runs. The
// harness-change path below already handles the swap by respawning the pane.
func (e *Engine) TriggerWithOptions(ctx stdctx.Context, workerID domain.SessionID, opts TriggerOptions) (TriggerResult, error) {
	override, overrideConfig, source, mode := opts.Harness, opts.Config, opts.Source, opts.InterfaceMode
	if source == "" {
		source = domain.ReviewTriggerManual
	}
	if (opts.Rerun || opts.RejectReviewedHead) && source == domain.ReviewTriggerAuto {
		return TriggerResult{}, errors.Errorf("%w: automatic review cannot request a rerun or same-commit rejection", ErrInvalid)
	}
	if workerID == "" {
		return TriggerResult{}, errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if override != "" && !override.IsKnown() {
		return TriggerResult{}, errors.Errorf("%w: unknown reviewer harness %q", ErrInvalid, override)
	}
	switch source {
	case domain.ReviewTriggerManual, domain.ReviewTriggerAgent, domain.ReviewTriggerAuto:
	default:
		return TriggerResult{}, errors.Errorf("%w: unknown review trigger source %q", ErrInvalid, source)
	}
	if mode != "" && mode != domain.ReviewerInterfaceChat && mode != domain.ReviewerInterfaceTUI {
		return TriggerResult{}, errors.Errorf("%w: unknown reviewer interface mode %q", ErrInvalid, mode)
	}
	if source == domain.ReviewTriggerAuto && mode != "" {
		return TriggerResult{}, errors.Errorf("%w: automatic review cannot override interface mode", ErrInvalid)
	}

	// Serialise concurrent triggers for this worker so the idempotency check
	// below (and the reviewer spawn that follows it) can't be raced into a
	// double-spawn. Held across the spawn deliberately: the loser then re-reads
	// the freshly-recorded run and short-circuits to Created:false.
	if err := e.waitForChatRecovery(ctx); err != nil {
		return TriggerResult{}, err
	}
	unlock := e.lockWorker(workerID)
	defer unlock()

	worker, ok, err := e.sessions.GetSession(ctx, workerID)
	if err != nil {
		return TriggerResult{}, err
	}
	if !ok {
		return TriggerResult{}, errors.Errorf("%w: worker session %q", ErrNotFound, workerID)
	}
	if opts.RequesterSessionID != "" {
		if source != domain.ReviewTriggerAgent {
			return TriggerResult{}, errors.Errorf("%w: only agent triggers can specify a requesting session", ErrInvalid)
		}
		if opts.RequesterSessionID != workerID {
			caller, found, err := e.sessions.GetSession(ctx, opts.RequesterSessionID)
			if err != nil {
				return TriggerResult{}, err
			}
			if !found || caller.ProjectID != worker.ProjectID || caller.IsTerminated {
				return TriggerResult{}, errors.Errorf("%w: requesting session must be active in this project", ErrInvalid)
			}
		}
	}
	if source == domain.ReviewTriggerAuto {
		if reason := autoReviewSessionReason(worker, e.clock()); reason != "" {
			return TriggerResult{SkipReason: reason}, nil
		}
	}
	if worker.IsTerminated {
		return TriggerResult{}, errors.Errorf("%w: worker session %q is terminated", ErrInvalid, workerID)
	}
	if worker.Metadata.WorkspacePath == "" {
		return TriggerResult{}, errors.Errorf("%w: worker session %q has no workspace to review", ErrInvalid, workerID)
	}
	if box.Root(worker.Metadata.WorkspacePath) != "" {
		return TriggerResult{}, errors.Errorf("%w: %w", ErrInvalid, ports.ErrWalledUnsupported)
	}

	trackedPRs, err := e.prs.ListPRsBySession(ctx, workerID)
	if err != nil {
		return TriggerResult{}, err
	}
	prs := trackedPRs
	if len(prs) == 0 {
		return TriggerResult{}, errors.Errorf("%w: %s", ErrInvalid, noTrackedPRMessage(worker, opts.BranchPRLookupFoundNone))
	}
	// Only closed or merged PRs are tracked: say so the same way, not just
	// that no PR head is open, unless the caller named one of them.
	noOpenPR := ""
	if strings.TrimSpace(opts.PRURL) == "" && !hasOpenPR(prs) {
		noOpenPR = noTrackedPRMessage(worker, opts.BranchPRLookupFoundNone)
	}
	if want := strings.TrimSpace(opts.PRURL); want != "" {
		// A targeted pass reviews only the named PR, matched by API or web URL.
		var only []domain.PullRequest
		for _, pr := range prs {
			if pr.URL == want || pr.HTMLURL == want {
				only = append(only, pr)
			}
		}
		if len(only) == 0 {
			return TriggerResult{}, errors.Errorf("%w: pull request %s is not tracked for worker %q", ErrNotFound, want, workerID)
		}
		prs = only
	}
	runs, err := e.store.ListReviewRunsBySession(ctx, workerID)
	if err != nil {
		return TriggerResult{}, err
	}

	if err := overrideConfig.Validate(); err != nil {
		return TriggerResult{}, errors.Errorf("%w: reviewer config: %w", ErrInvalid, err)
	}

	opts.Source = source

	// A project with several configured reviewers (and no per-session or
	// per-call reviewer choice) runs every reviewer independently against the
	// same PR heads, sequentially. Each reviewer keeps its own review row,
	// terminal and runs, so verdicts stay attributed per harness.
	if override == "" && overrideConfig.IsZero() && worker.ReviewerHarness == "" && worker.ReviewerConfig.IsZero() {
		selections, err := e.projectReviewerSelections(ctx, worker)
		if err != nil {
			return TriggerResult{}, err
		}
		if len(selections) > 1 {
			return e.triggerConfiguredReviewers(ctx, worker, prs, trackedPRs, selections, opts, noOpenPR)
		}
	}

	harness, config, err := e.reviewerSelection(ctx, worker)
	if err != nil {
		return TriggerResult{}, err
	}
	return e.triggerReviewer(ctx, worker, prs, trackedPRs, runs, harness, config, opts, noOpenPR, nil)
}

// ReviewerFailure is one configured reviewer that failed to start.
type ReviewerFailure struct {
	Harness domain.ReviewerHarness `json:"harness"`
	Error   string                 `json:"error"`
}

// triggerConfiguredReviewers runs one trigger pass per configured reviewer.
// A failure in one reviewer never blocks the others: its runs are recorded as
// failed (never approved) and reported in ReviewerFailures while another
// reviewer started or is still running. A manual or agent trigger returns the
// failure when no reviewer is reviewing; every trigger errors when no
// configured reviewer could be started or reused.
func (e *Engine) triggerConfiguredReviewers(ctx stdctx.Context, worker domain.SessionRecord, prs, trackedPRs []domain.PullRequest, selections []domain.ReviewerConfig, opts TriggerOptions, noOpenPR string) (TriggerResult, error) {
	configured := make(map[domain.ReviewerHarness]bool, len(selections))
	for _, sel := range selections {
		configured[sel.Harness] = true
	}
	var combined TriggerResult
	var errs, failures []error
	// active reports that some reviewer started a pass or is still running one.
	active := false
	skipReasons := map[string]bool{}
	// Cancel does not wait for this worker's trigger lock, so it can land
	// between or during reviewer launches. Once one has started, no further
	// reviewer starts.
	gen := e.cancelGen(worker.ID)
	for _, sel := range selections {
		if e.cancelGen(worker.ID) != gen {
			break
		}
		runs, err := e.store.ListReviewRunsBySession(ctx, worker.ID)
		if err != nil {
			return TriggerResult{}, err
		}
		res, err := e.triggerReviewer(ctx, worker, prs, trackedPRs, runs, sel.Harness, sel.AgentConfig, opts, noOpenPR, configured)
		if err != nil {
			wrapped := errors.Errorf("reviewer %s: %w", sel.Harness, err)
			errs = append(errs, wrapped)
			// A reviewer that already covers the head had nothing to start; that
			// is not a failure to report while another reviewer started.
			if !errors.Is(err, ErrHeadAlreadyReviewed) && !errors.Is(err, ErrReviewAlreadyRunning) {
				failures = append(failures, wrapped)
				combined.ReviewerFailures = append(combined.ReviewerFailures, ReviewerFailure{Harness: sel.Harness, Error: err.Error()})
			}
			if errors.Is(err, ErrReviewAlreadyRunning) {
				// This reviewer's own pass is still running, so a review is in
				// progress.
				active = true
			}
			continue
		}
		if res.Created || HasRunningRun(reviewRunsForHarness(res.Runs, sel.Harness), sel.Harness) {
			active = true
		}
		if res.SkipReason != "" {
			skipReasons[res.SkipReason] = true
		}
		combined.CreatedRuns = append(combined.CreatedRuns, res.CreatedRuns...)
		if res.Created && !combined.Created {
			combined.Created = true
			combined.Run = res.Run
			combined.ReviewerHandleID = res.ReviewerHandleID
			combined.ReviewerSurface = res.ReviewerSurface
		}
		if combined.Run.ID == "" {
			combined.Run = res.Run
		}
		if combined.ReviewerHandleID == "" {
			combined.ReviewerHandleID = res.ReviewerHandleID
		}
		if combined.ReviewerSurface.ReviewID == "" {
			combined.ReviewerSurface = res.ReviewerSurface
		}
		// A cancel that started while this reviewer launched may have read the
		// runs before its pass existed, so stop the pass here.
		if e.cancelGen(worker.ID) != gen {
			if res.Created {
				if err := e.cancelReviewerPass(ctx, worker.ID, sel.Harness); err != nil {
					return TriggerResult{}, err
				}
			}
			break
		}
	}
	if !combined.Created && len(skipReasons) == 1 {
		for reason := range skipReasons {
			combined.SkipReason = reason
		}
	}
	// A person or agent asked for a review: when a reviewer failed to start and
	// no other reviewer is reviewing, say so instead of answering as a reuse.
	// Automatic sweeps keep the partial result and report reviewer_failed.
	if !active && len(failures) > 0 && opts.Source != domain.ReviewTriggerAuto {
		return TriggerResult{}, errors.Join(failures...)
	}
	// Every reviewer erroring is an error, unless one is still running while
	// another failed to start: that failure is reported with the result.
	if len(errs) == len(selections) && (len(failures) == 0 || !active) {
		return TriggerResult{}, errors.Join(errs...)
	}
	runs, err := e.store.ListReviewRunsBySession(ctx, worker.ID)
	if err != nil {
		return TriggerResult{}, err
	}
	combined.Runs = runs
	harnesses := make([]domain.ReviewerHarness, 0, len(selections))
	for _, sel := range selections {
		harnesses = append(harnesses, sel.Harness)
	}
	combined.Reviews = PlanReviewers(prs, runs, harnesses)
	return combined, nil
}

// cancelReviewerPass interrupts one reviewer and cancels its in-flight passes,
// as Cancel would have had it seen them.
func (e *Engine) cancelReviewerPass(ctx stdctx.Context, workerID domain.SessionID, harness domain.ReviewerHarness) error {
	review, ok, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, harness)
	if err != nil {
		return err
	}
	hasReviewer := ok && review.ReviewerHandleID != ""
	if hasReviewer {
		if err := e.launcher.Cancel(ctx, review.ReviewerHandleID, harness); err != nil {
			alive, aliveErr := e.launcher.Alive(ctx, review.ReviewerHandleID, review.ReviewerLaunchID)
			if aliveErr != nil || alive {
				return err
			}
		}
	}
	active, err := e.store.ListActiveReviewRunsBySession(ctx, workerID)
	if err != nil {
		return err
	}
	now := e.clock()
	for _, run := range active {
		if run.Harness != harness || !reviewRunInFlight(run.Status) {
			continue
		}
		if err := e.cancelRun(ctx, run, review, hasReviewer, now); err != nil {
			return err
		}
	}
	return nil
}

// triggerReviewer runs one reviewer harness over the worker's PRs. configured
// is non-nil only when several project reviewers run side by side: planning,
// stale-run reconciliation and pane cleanup are then scoped to this harness
// so one reviewer never cancels or destroys another configured reviewer.
func (e *Engine) triggerReviewer(
	ctx stdctx.Context,
	worker domain.SessionRecord,
	prs []domain.PullRequest,
	trackedPRs []domain.PullRequest,
	runs []domain.ReviewRun,
	harness domain.ReviewerHarness,
	config domain.AgentConfig,
	opts TriggerOptions,
	noOpenPR string,
	configured map[domain.ReviewerHarness]bool,
) (TriggerResult, error) {
	override, overrideConfig, source, mode := opts.Harness, opts.Config, opts.Source, opts.InterfaceMode
	workerID := worker.ID
	multi := configured != nil
	var err error
	resolvedHarness := harness
	resolvedConfig := config
	hasHarnessOverride := override != ""
	hasConfigOverride := false
	if hasHarnessOverride {
		override = e.installedReviewer(ctx, override, false)
		harness = override
		if override == resolvedHarness {
			config = mergeReviewerAgentConfig(resolvedConfig, overrideConfig)
			hasConfigOverride = config != resolvedConfig
		} else if !overrideConfig.IsZero() {
			config = mergeReviewerAgentConfig(domain.AgentConfig{}, overrideConfig)
		} else {
			config = domain.AgentConfig{}
		}
	} else if !overrideConfig.IsZero() {
		config = mergeReviewerAgentConfig(config, overrideConfig)
		hasConfigOverride = config != resolvedConfig
	}
	// Kiro only warns about an unknown level and runs at the model default, so
	// a per-pass level for a Kiro reviewer is checked here, where it can still
	// fail the trigger: an unknown level, or any level on a CLI without --effort,
	// which the adapter would otherwise drop. That matches a Kiro worker, whose
	// requested level fails the spawn. Saved and inherited levels are checked by
	// the adapter, which drops them.
	if harness == domain.ReviewerKiro && strings.TrimSpace(overrideConfig.Effort) != "" {
		if _, ok := kiroagent.NormalizeEffort(overrideConfig.Effort); !ok {
			return TriggerResult{}, errors.Errorf("%w: reviewer config: effort %q is not a Kiro level (%s)",
				ErrInvalid, overrideConfig.Effort, strings.Join(kiroagent.EffortLevels, ", "))
		}
		if supported, known, version := kiroEffortProbe(ctx); known && !supported {
			return TriggerResult{}, errors.Errorf("%w: reviewer config: Kiro CLI %s has no --effort; it needs %s or newer",
				ErrInvalid, version, kiroagent.MinimumEffortVersion)
		}
	}
	reviewRows, err := e.store.ListReviewsBySession(ctx, workerID)
	if err != nil {
		return TriggerResult{}, err
	}
	if multi {
		// Configured reviewers run side by side, so none releases another's pane.
		kept := reviewRows[:0:0]
		for _, row := range reviewRows {
			if !configured[row.Harness] {
				kept = append(kept, row)
			}
		}
		reviewRows = kept
	}
	reviewRow, hasReview, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, harness)
	if err != nil {
		return TriggerResult{}, err
	}
	selectedMode := mode
	if selectedMode == "" && hasReview {
		selectedMode = reviewRow.InterfaceMode
	}
	if selectedMode == "" {
		selectedMode = e.launcher.InterfaceMode(harness)
	}
	if selectedMode == domain.ReviewerInterfaceChat && e.launcher.InterfaceMode(harness) != domain.ReviewerInterfaceChat {
		if mode != "" {
			return TriggerResult{}, errors.Errorf("%w: reviewer %q does not support Chat", ErrInvalid, harness)
		}
		selectedMode = domain.ReviewerInterfaceTUI
	}
	// Another reviewer that is still working keeps running: a worker may ask
	// several reviewers for opinions on the same commit at once. Only idle
	// panes of other reviewers are released.
	if err := e.destroyIdleOtherReviewerHandles(ctx, workerID, harness, reviewRows, runs); err != nil {
		return TriggerResult{}, err
	}
	modeChanging := hasReview && reviewRow.InterfaceMode != "" && reviewRow.InterfaceMode != selectedMode
	secondOpinionOverride := hasConfigOverride || (modeChanging && mode != "")
	if modeChanging {
		hasConfigOverride = true
	}
	// Settle any run the next reaper pass would end, so this
	// trigger never plans over a reviewer that is already gone.
	if settled, err := e.evaluateSessionLocked(ctx, workerID); err != nil {
		return TriggerResult{}, err
	} else if settled {
		runs, err = e.store.ListReviewRunsBySession(ctx, workerID)
		if err != nil {
			return TriggerResult{}, err
		}
		if reviewRow, hasReview, err = e.store.GetReviewBySessionAndHarness(ctx, workerID, harness); err != nil {
			return TriggerResult{}, err
		}
	}
	// With several configured reviewers, same-commit checks look only at this
	// reviewer's own passes: another reviewer's pass on a head must not make
	// this one's look already done. Legacy runs without a recorded harness
	// belong to no reviewer (matching PlanReviewers and the auto-review
	// coordinator).
	ownRuns := runs
	if multi {
		ownRuns = reviewRunsForHarness(runs, harness)
	}
	if reviewRunsCancellingForHarness(ownRuns, harness) {
		// The reviewer is still being stopped and may yet be force-killed;
		// work handed to it now would die with it.
		if source == domain.ReviewTriggerAuto {
			return TriggerResult{SkipReason: "reviewer_stopping"}, nil
		}
		return TriggerResult{}, errors.Errorf("%w: %s is still stopping its previous review; try again in a few seconds", ErrReviewAlreadyRunning, harness)
	}
	hadRunningReviewer := HasRunningRun(ownRuns, harness)
	reviews := Plan(prs, runs)
	if multi {
		// Each configured reviewer judges every head on its own; another
		// reviewer's verdict must not make this one's pass look up to date.
		reviews = Plan(prs, reviewRunsForHarness(runs, harness))
	}
	if source == domain.ReviewTriggerAuto || opts.Rerun {
		planner := Plan
		if source == domain.ReviewTriggerAuto {
			planner = PlanAuto
		}
		reviews = planner(prs, reviewRunsForHarness(runs, harness))
		// Automatic sweeps may discover another eligible PR while this harness is
		// already reviewing one. Reconciliation above has proved the reviewer
		// terminal is still alive, so do not append work to its active batch. A
		// later sweep can start the remaining PR after the current run terminates.
		if hadRunningReviewer {
			// A person's rerun reuses the pass already running for this reviewer;
			// an agent asked for new work and must hear that none started.
			if opts.Rerun && source == domain.ReviewTriggerAgent {
				return TriggerResult{}, nothingToReviewError(reviews, ownRuns, harness, true, noOpenPR)
			}
			return TriggerResult{
				Run:              firstReusableRun(reviews),
				ReviewerHandleID: legacyReviewerHandle(reviewRow),
				Created:          false,
				Reviews:          reviews,
				Runs:             runs,
				ReviewerSurface:  reviewerSurface(reviewRow),
			}, nil
		}
	}

	var due []PRReviewState
	for _, reviewState := range reviews {
		// A PR that is already up to date has nothing due — unless the caller asked
		// for a different reviewer than the one that produced that verdict. Picking
		// another agent is precisely a request for a second opinion on this commit,
		// so refusing it makes the reviewer choice inert exactly when it is most
		// useful. Ineligible PRs stay excluded: nothing can review those.
		eligible := reviewState.Status == ReviewStateNeedsReview || (source != domain.ReviewTriggerAuto && reviewState.Status == ReviewStateChangesRequested) || (opts.Rerun && reviewState.Status != ReviewStateIneligible)
		if source == domain.ReviewTriggerAuto && autoReviewHeadBlocked(ownRuns, reviewState.PRURL, reviewState.TargetSHA, harness) {
			eligible = false
		}
		switch {
		case reviewState.Status == ReviewStateIneligible:
			continue
		case opts.Rerun:
			// An explicit rerun reviews the head again, except that one reviewer
			// is never started twice on the same head concurrently.
			if headRunningForHarness(ownRuns, reviewState.PRURL, reviewState.TargetSHA, harness) {
				continue
			}
		case opts.RejectReviewedHead:
			// Any pass on this head, running or complete, by any reviewer (by this
			// reviewer when several are configured), means it is not due; the
			// caller asked to hear about that, not reuse it.
			if headHasReview(ownRuns, reviewState.PRURL, reviewState.TargetSHA) {
				continue
			}
		case !eligible && !secondOpinionWanted(reviewState, hasHarnessOverride, secondOpinionOverride, harness):
			continue
		}
		due = append(due, reviewState)
	}
	previousReview := reviewRow

	var checkout string
	var replaceWorkspaceSurface bool
	if len(due) > 0 {
		workspace, err := e.workspaceReview(ctx, worker)
		if err != nil {
			return TriggerResult{}, err
		}
		if workspace != nil {
			var previousCheckout string
			if hasReview && !reviewRow.IsArchived {
				previousCheckout, _, err = workspace.previousCheckout(ctx, worker, reviewRow, reviewRunsForReview(runs, reviewRow.ID), false)
				if ctx.Err() != nil {
					return TriggerResult{}, ctx.Err()
				}
				if err != nil && !errors.Is(err, ErrInvalid) {
					return TriggerResult{}, err
				}
			}
			var activeCheckout string
			if hadRunningReviewer {
				if previousCheckout == "" {
					return TriggerResult{}, errors.Errorf("%w: cannot identify the active workspace reviewer checkout", ErrReviewAlreadyRunning)
				}
				activeCheckout = previousCheckout
			}
			due, checkout, err = workspace.batch(ctx, worker, prs, due, source == domain.ReviewTriggerAuto, activeCheckout)
			if err != nil {
				return TriggerResult{}, err
			}
			if len(due) == 0 {
				return TriggerResult{SkipReason: "workspace_checkout_unavailable", Reviews: reviews, Runs: runs}, nil
			}
			replaceWorkspaceSurface = hasReview && !sameWorkspacePath(checkout, previousCheckout)
			worker.Metadata.WorkspacePath = checkout
		}
	}
	staleLaunchPolicy := hasReview && selectedMode != domain.ReviewerInterfaceChat && reviewRow.ReviewerHandleID != "" &&
		!e.launcherPolicyCurrent(ctx, harness, reviewRow.ReviewerHandleID, reviewRow.ReviewerLaunchID)
	replaceSurface := hasConfigOverride || replaceWorkspaceSurface || staleLaunchPolicy
	now := e.clock()
	reviewRow, err = e.upsertReview(ctx, worker, harness, reviewRow.ReviewerHandleID, reviewRow.AgentSessionID, reviewRow.ReviewerLaunchID, "", domain.ActivityActive, now)
	if err != nil {
		return TriggerResult{}, err
	}

	// A live pane or a resumed native session keeps the model its launch
	// started with (OpenCode 2 stores it on the session), so a pass that wants
	// another model needs a fresh reviewer even when no override was passed,
	// for example after the project's reviewer model changed. While a pass is
	// still running, its reviewer is left alone: replacing the pane would kill
	// that review, which is not restarted here. The new task then queues behind
	// it on the serving model and is recorded with that model, so the change
	// is still seen, and applied, on the next trigger. A surface that is being
	// replaced anyway (config override, new checkout, outdated launch policy)
	// gets a fresh reviewer on config.Model, so there is no serving model to keep.
	servingModel, servingKnown := launchedModel(runs, harness, reviewRow.ReviewerLaunchID)
	modelChanged := servingKnown && servingModel != strings.TrimSpace(config.Model)
	keepServingReviewer := modelChanged && hadRunningReviewer && !replaceSurface
	runModel := config.Model
	if keepServingReviewer {
		runModel = servingModel
	}
	var created []domain.ReviewRun
	type staleSupersede struct {
		prURL     string
		targetSHA string
	}
	var pendingSupersedes []staleSupersede
	var restarted []domain.ReviewRun
	batchID := ""
	for _, reviewState := range due {
		if replaceSurface {
			pendingSupersedes = append(pendingSupersedes, staleSupersede{prURL: reviewState.PRURL, targetSHA: reviewState.TargetSHA})
			if reviewState.LatestRun != nil && reviewRunInFlight(reviewState.LatestRun.Status) && (reviewState.LatestRun.Harness == harness || reviewState.LatestRun.Harness == "") {
				restarted = append(restarted, *reviewState.LatestRun)
				continue
			}
		} else if err := e.supersedeOlderRuns(ctx, workerID, reviewState.PRURL, reviewState.TargetSHA); err != nil {
			return TriggerResult{}, err
		}
		if batchID == "" {
			batchID = e.newID()
		}
		run := domain.ReviewRun{
			ID:                 e.newID(),
			ReviewID:           reviewRow.ID,
			SessionID:          workerID,
			BatchID:            batchID,
			Harness:            harness,
			TriggerSource:      source,
			RequesterSessionID: opts.RequesterSessionID,
			PRURL:              reviewState.PRURL,
			TargetSHA:          reviewState.TargetSHA,
			Status:             domain.ReviewRunQueued,
			Verdict:            domain.VerdictNone,
			CreatedAt:          now,
			// Completion refreshes this snapshot before delivery. Keeping the
			// trigger-time value also makes a running pass truthful in the API.
			AutoInjectReview: worker.AutoInjectReview,
			ReviewerModel:    runModel,
		}
		if err := e.store.InsertReviewRun(ctx, run); err != nil {
			if errors.Is(err, domain.ErrDuplicateReviewRun) {
				if existing, ok, getErr := e.store.GetReviewRunBySessionPRSHAAndHarness(ctx, workerID, reviewState.PRURL, reviewState.TargetSHA, harness); getErr != nil {
					return TriggerResult{}, getErr
				} else if ok {
					reviews = replaceReviewLatestRun(reviews, reviewState.PRURL, reviewState.TargetSHA, existing)
					continue
				}
			}
			return TriggerResult{}, err
		}
		created = append(created, run)
		reviews = replaceReviewLatestRun(reviews, reviewState.PRURL, reviewState.TargetSHA, run)
	}
	var supersededOnReplacement []domain.ReviewRun
	if staleLaunchPolicy && (len(created) > 0 || len(restarted) > 0) {
		tracked := pullRequestsByURL(trackedPRs)
		for _, run := range otherRunsServedBy(runs, harness, reviewRow.ReviewerLaunchID, restarted) {
			if pr, ok := tracked[run.PRURL]; ok && pr.HeadSHA != "" && pr.HeadSHA != run.TargetSHA {
				supersededOnReplacement = append(supersededOnReplacement, run)
				continue
			}
			restarted = append(restarted, run)
		}
	}
	if len(created) == 0 && len(restarted) == 0 {
		if modeChanging && mode == "" {
			if err := e.stopReviewChatWork(ctx, reviewRow); err != nil {
				return TriggerResult{}, err
			}
			if err := e.setReviewerInterfaceMode(ctx, reviewRow.ID, selectedMode, now); err != nil {
				return TriggerResult{}, err
			}
			if err := e.store.ClearReviewerHandleByHarness(ctx, workerID, harness); err != nil {
				return TriggerResult{}, err
			}
			if _, err := e.store.UpdateReviewAgentSessionID(ctx, reviewRow.ID, ""); err != nil {
				return TriggerResult{}, err
			}
			reviewRow.InterfaceMode = selectedMode
			reviewRow.ReviewerHandleID = ""
			reviewRow.AgentSessionID = ""
			reviewRow.ProviderConversationID = ""
			reviewRow.ControllerGeneration = ""
		}
		if opts.RejectReviewedHead || (opts.Rerun && source == domain.ReviewTriggerAgent) {
			return TriggerResult{}, nothingToReviewError(reviews, ownRuns, harness, opts.Rerun, noOpenPR)
		}
		return TriggerResult{Run: firstReusableRun(reviews), ReviewerHandleID: legacyReviewerHandle(reviewRow), Created: false, Reviews: reviews, Runs: runs, ReviewerSurface: reviewerSurface(reviewRow)}, nil
	}

	failRunsWithContext := func(settleCtx stdctx.Context, reason domain.ReviewFailureReason, err error) error {
		if failErr := e.failRuns(settleCtx, created, reason, err); failErr != nil {
			err = errors.Join(err, failErr)
		}
		// A restarted pass whose replacement did not start is still served by
		// the previous reviewer. If that reviewer was stopped, rollback has
		// already failed it and this is a no-op.
		if revertErr := e.revertRelaunch(settleCtx, restarted); revertErr != nil {
			err = errors.Join(err, revertErr)
		}
		return err
	}
	failRuns := func(reason domain.ReviewFailureReason, err error) error {
		return failRunsWithContext(ctx, reason, err)
	}

	reviewerRules, err := e.reviewerRules(ctx, worker.ProjectID)
	if err != nil {
		return TriggerResult{}, failRuns(domain.ReviewFailurePreflightFailed, err)
	}
	previousHandleID := reviewRow.ReviewerHandleID
	previousAgentSessionID := reviewRow.AgentSessionID
	previousLaunchID := reviewRow.ReviewerLaunchID
	deferInitialMessage := modeChanging && previousHandleID != ""
	handleID := ""
	spawned := false
	previousStopped := false
	probePreviousAlive := func() (bool, error) {
		probeCtx, cancel := stdctx.WithTimeout(stdctx.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		return e.launcher.Alive(probeCtx, previousHandleID, previousLaunchID)
	}
	rollbackReplacement := func(cause error) error {
		rollbackNow := e.clock()
		if cleanupErr := e.destroyFailedLaunch(ctx, handleID); cleanupErr != nil {
			cause = errors.Join(cause, cleanupErr)
		}
		rollbackCtx, cancel := stdctx.WithTimeout(stdctx.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if hasReview {
			var restoredActivity domain.ActivityState
			if previousStopped {
				previousReview.ControllerGeneration = ""
				previousReview.ReviewerActivityState = domain.ActivityExited
				restoredActivity = domain.ActivityExited
			}
			if previousReview.IsArchived || modeChanging || checkout != "" || (replaceSurface && selectedMode == domain.ReviewerInterfaceChat) {
				if ok, rollbackErr := e.store.RestoreReviewLaunchState(rollbackCtx, previousReview, rollbackNow); rollbackErr != nil {
					cause = errors.Join(cause, errors.Errorf("restore previous reviewer surface: %w", rollbackErr))
				} else if !ok {
					cause = errors.Join(cause, errors.Errorf("%w: reviewer %q", ErrNotFound, previousReview.ID))
				}
			} else if _, rollbackErr := e.upsertReview(rollbackCtx, worker, harness, previousHandleID, previousAgentSessionID, previousLaunchID, "", restoredActivity, now); rollbackErr != nil {
				cause = errors.Join(cause, errors.Errorf("rollback review row: %w", rollbackErr))
			}
		}
		if previousStopped {
			if err := e.failRuns(rollbackCtx, restarted, domain.ReviewFailureLaunchFailed, cause); err != nil {
				cause = errors.Join(cause, err)
			}
			if err := e.failRuns(rollbackCtx, supersededOnReplacement, domain.ReviewFailureLaunchFailed, cause); err != nil {
				cause = errors.Join(cause, err)
			}
		}
		return failRunsWithContext(rollbackCtx, domain.ReviewFailureLaunchFailed, cause)
	}

	queueRuns := append([]domain.ReviewRun{}, restarted...)
	queueRuns = append(queueRuns, created...)
	queue := reviewQueue(queueRuns)
	launchRun := queueRuns[0]
	freshReviewer := replaceSurface || (modelChanged && !keepServingReviewer)
	launchAgentSessionID := reviewRow.AgentSessionID
	if freshReviewer || selectedMode == domain.ReviewerInterfaceChat {
		launchAgentSessionID = ""
	}
	persistedAgentSessionID := launchAgentSessionID
	if !freshReviewer && reviewRow.ReviewerHandleID != "" && reviewerPaneReusable(reviewRow, hadRunningReviewer) {
		alive, err := e.launcher.Alive(ctx, reviewRow.ReviewerHandleID, reviewRow.ReviewerLaunchID)
		if err != nil {
			return TriggerResult{}, failRuns(domain.ReviewFailureLaunchFailed, err)
		}
		if alive {
			handleID = reviewRow.ReviewerHandleID
		}
	}
	if handleID == "" {
		// Each pass gets a fresh reviewer process on the same stable terminal
		// handle when there is no resumable live agent session to notify.
		launchID := e.newID()
		if err := e.markRunsLaunching(ctx, created, launchID); err != nil {
			return TriggerResult{}, failRuns(domain.ReviewFailureLaunchFailed, err)
		}
		releaseHarness, err := e.beginHarnessUse(harness)
		if err != nil {
			return TriggerResult{}, failRuns(domain.ReviewFailurePreflightFailed, err)
		}
		defer releaseHarness()
		if err := e.launcher.Preflight(ctx, harness, worker.Metadata.WorkspacePath, selectedMode); err != nil {
			return TriggerResult{}, failRuns(domain.ReviewFailurePreflightFailed, errors.Errorf("reviewer preflight: %w", err))
		}
		// A review owns one Chat controller. Stop it while its durable fence
		// still belongs to it before a config replacement claims a new epoch.
		if replaceSurface && !modeChanging && selectedMode == domain.ReviewerInterfaceChat {
			if err := e.stopReviewChatWork(ctx, reviewRow); err != nil {
				return TriggerResult{}, failRuns(domain.ReviewFailureLaunchFailed, err)
			}
			previousStopped = true
		}
		// A restarted pass is now waiting on the replacement launch, so a hung
		// launch is bounded by LaunchTimeout like a new one.
		if err := e.markRunsRelaunching(ctx, restarted, launchID, config.Model); err != nil {
			return TriggerResult{}, rollbackReplacement(err)
		}
		var checkoutRunID string
		if checkout != "" {
			checkoutRunID = launchRun.ID
		}
		reviewRow, err = e.upsertReview(ctx, worker, harness, reviewRow.ReviewerHandleID, launchAgentSessionID, launchID, checkoutRunID, "", now)
		if err != nil {
			return TriggerResult{}, rollbackReplacement(err)
		}
		if reviewRow.IsArchived {
			// Chat must be active before its controller can claim ownership. Only
			// reopen once launch work is due; rollback restores the archive on failure.
			reviewRow.IsArchived = false
			reviewRow.ReviewerActivityState = domain.ActivityActive
			if err := e.store.UpsertReview(ctx, reviewRow); err != nil {
				return TriggerResult{}, rollbackReplacement(err)
			}
		}
		if err := e.setReviewerInterfaceMode(ctx, reviewRow.ID, selectedMode, now); err != nil {
			return TriggerResult{}, rollbackReplacement(err)
		}
		projectEnv, err := e.projectEnv(ctx, worker.ProjectID)
		if err != nil {
			return TriggerResult{}, rollbackReplacement(err)
		}
		launchSpec := reviewLaunchSpec(worker, harness, config, reviewerRules, launchRun, queue, 0, launchAgentSessionID, launchID)
		launchSpec.ProjectEnv = projectEnv
		launchSpec.InterfaceMode = selectedMode
		launchSpec.DeferInitialMessage = deferInitialMessage
		if staleLaunchPolicy && !modeChanging && reviewerHandleName(previousHandleID) == reviewerHandleID(workerID) {
			launchSpec.ReplaceTerminalHandleID = previousHandleID
		}
		if selectedMode == domain.ReviewerInterfaceChat && !replaceSurface {
			launchSpec.ProviderConversationID = reviewRow.ProviderConversationID
		}
		launch, err := e.launcher.Spawn(ctx, launchSpec)
		if err != nil {
			handleID = launch.HandleID
			previousStopped = previousStopped || (handleID != "" && launchSpec.ReplaceTerminalHandleID != "")
			// Spawn can fail after destroying the previous terminal pane.
			if replaceSurface && !previousStopped && previousHandleID != "" && selectedMode != domain.ReviewerInterfaceChat {
				if alive, aliveErr := probePreviousAlive(); aliveErr == nil && !alive {
					previousStopped = true
				}
			}
			return TriggerResult{}, rollbackReplacement(errors.Errorf("launch reviewer: %w", err))
		}
		handleID = launch.HandleID
		spawned = true
		previousStopped = previousStopped || launchSpec.ReplaceTerminalHandleID != ""
		if launch.LaunchID != "" {
			reviewRow.ReviewerLaunchID = launch.LaunchID
		}
		if launch.AgentSessionID != "" {
			persistedAgentSessionID = launch.AgentSessionID
		}
	} else {
		if err := e.markRunsLaunching(ctx, created, reviewRow.ReviewerLaunchID); err != nil {
			return TriggerResult{}, failRuns(domain.ReviewFailureLaunchFailed, err)
		}
		launchSpec := reviewLaunchSpec(worker, harness, config, reviewerRules, launchRun, queue, 0, reviewRow.AgentSessionID, reviewRow.ReviewerLaunchID)
		launchSpec.InterfaceMode = selectedMode
		if err := e.launcher.Notify(ctx, handleID, launchSpec); err != nil {
			return TriggerResult{}, failRuns(domain.ReviewFailureLaunchFailed, errors.Errorf("notify reviewer: %w", err))
		}
	}
	failPostSpawn := func(err error, destroyHandle bool) error {
		terminalHandover := len(restarted)+len(supersededOnReplacement) > 0
		replacing := terminalHandover && spawned && replaceSurface && selectedMode != domain.ReviewerInterfaceChat
		if replacing && previousHandleID != "" && !previousStopped {
			// The same handle now belongs to the replacement launch.
			if previousHandleID == handleID {
				previousStopped = true
			} else if alive, aliveErr := probePreviousAlive(); aliveErr == nil && !alive {
				previousStopped = true
			}
		}
		if previousReview.IsArchived || modeChanging || (checkout != "" && spawned) || replacing {
			return rollbackReplacement(err)
		}
		if destroyHandle && handleID != "" {
			destroyCtx, cancelDestroy := stdctx.WithTimeout(stdctx.WithoutCancel(ctx), 15*time.Second)
			_ = e.launcher.Destroy(destroyCtx, handleID)
			cancelDestroy()
		}
		settleCtx, cancel := stdctx.WithTimeout(stdctx.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		return failRunsWithContext(settleCtx, domain.ReviewFailureLaunchFailed, err)
	}
	for _, stale := range pendingSupersedes {
		if err := e.supersedeOlderRuns(ctx, workerID, stale.prURL, stale.targetSHA); err != nil {
			return TriggerResult{}, failPostSpawn(err, true)
		}
	}
	supersededAt := e.clock()
	for _, run := range supersededOnReplacement {
		if _, err := e.transitionRun(ctx, run, inFlightRunStatuses, domain.ReviewRunSuperseded, domain.ReviewRunPatch{EndedAt: &supersededAt}); err != nil {
			return TriggerResult{}, failPostSpawn(err, true)
		}
	}
	if freshReviewer && persistedAgentSessionID == "" && reviewRow.ID != "" {
		if _, err := e.store.UpdateReviewAgentSessionID(ctx, reviewRow.ID, ""); err != nil {
			return TriggerResult{}, failPostSpawn(err, true)
		}
	}
	reviewRow, err = e.upsertReview(ctx, worker, harness, handleID, persistedAgentSessionID, reviewRow.ReviewerLaunchID, "", "", now)
	if err != nil {
		return TriggerResult{}, failPostSpawn(err, checkout == "" || spawned)
	}
	if replaceSurface && !previousStopped && previousHandleID != "" && previousHandleID != handleID {
		if err := e.launcher.Destroy(ctx, previousHandleID); err != nil {
			if modeChanging || replaceWorkspaceSurface {
				return TriggerResult{}, rollbackReplacement(errors.Errorf("destroy previous reviewer: %w", err))
			}
			if _, rollbackErr := e.upsertReview(ctx, worker, harness, previousHandleID, previousAgentSessionID, "", "", "", now); rollbackErr != nil {
				return TriggerResult{}, failRuns(domain.ReviewFailureLaunchFailed, errors.Errorf("destroy previous reviewer: %w; rollback review row: %w", err, rollbackErr))
			}
			if handleID != "" {
				if destroyNewErr := e.launcher.Destroy(ctx, handleID); destroyNewErr != nil {
					return TriggerResult{}, failRuns(domain.ReviewFailureLaunchFailed, errors.Errorf("destroy previous reviewer: %w; cleanup replacement reviewer: %w", err, destroyNewErr))
				}
			}
			return TriggerResult{}, failRuns(domain.ReviewFailureLaunchFailed, errors.Errorf("destroy previous reviewer: %w", err))
		}
		previousStopped = true
		if deferInitialMessage {
			launchSpec := reviewLaunchSpec(worker, harness, config, reviewerRules, launchRun, queue, 0, persistedAgentSessionID, reviewRow.ReviewerLaunchID)
			launchSpec.InterfaceMode = selectedMode
			if err := e.launcher.Notify(ctx, handleID, launchSpec); err != nil {
				return TriggerResult{}, rollbackReplacement(errors.Errorf("notify replacement reviewer: %w", err))
			}
		}
	}
	// The prompt reached the reviewer: from here the reaper-driven run
	// lifecycle owns it.
	startedAt := e.clock()
	for i := range created {
		created[i].ReviewID = reviewRow.ID
		run, err := e.markRunRunning(ctx, created[i], []domain.ReviewRunStatus{domain.ReviewRunLaunching}, reviewRow.ReviewerLaunchID, startedAt)
		if err != nil {
			return TriggerResult{}, err
		}
		created[i] = run
		reviews = replaceReviewLatestRun(reviews, run.PRURL, run.TargetSHA, run)
	}
	for i := range restarted {
		// A restarted pass keeps its row but is now served by the new launch.
		run, err := e.markRunRunning(ctx, restarted[i], []domain.ReviewRunStatus{domain.ReviewRunLaunching, domain.ReviewRunRunning}, reviewRow.ReviewerLaunchID, startedAt)
		if err != nil {
			return TriggerResult{}, err
		}
		restarted[i] = run
	}
	if err := e.stopLateReviewer(ctx, reviewRow, handleID, spawned, append(append([]domain.ReviewRun{}, created...), restarted...)); err != nil {
		return TriggerResult{}, err
	}
	if len(restarted) > 0 {
		launchRun = restarted[0]
	} else {
		launchRun = created[0]
	}
	triggerRuns := append([]domain.ReviewRun{}, created...)
	triggerRuns = append(triggerRuns, runs...)
	resultRun := launchRun
	createdFlag := len(created) > 0 || len(restarted) > 0
	return TriggerResult{Run: resultRun, ReviewerHandleID: legacyReviewerHandle(reviewRow), Created: createdFlag, Reviews: reviews, Runs: triggerRuns, CreatedRuns: created, ReviewerSurface: reviewerSurface(reviewRow)}, nil
}

func autoReviewSessionReason(worker domain.SessionRecord, now time.Time) string {
	switch {
	case !worker.AutoReviewEnabled:
		return "disabled"
	case worker.Kind != domain.KindWorker:
		return "not_worker"
	case worker.IsTerminated:
		return "terminated"
	case worker.Activity.State != domain.ActivityIdle:
		return "not_idle"
	case worker.Activity.LastActivityAt.IsZero() || now.Sub(worker.Activity.LastActivityAt) < time.Minute:
		return "idle_threshold_not_met"
	default:
		return ""
	}
}

// noTrackedPRMessage explains a trigger with no PR to review and gives the
// exact retry command, since the PR may simply not be discovered yet. It says
// the worker's branch has no open PR only when a lookup found none.
func noTrackedPRMessage(worker domain.SessionRecord, branchLookupFoundNone bool) string {
	retry := fmt.Sprintf("`ao review trigger %s --pr <url>`", worker.ID)
	if branch := strings.TrimSpace(worker.Metadata.Branch); branch != "" && branchLookupFoundNone {
		return fmt.Sprintf("Orchestrator is not tracking an open PR for worker %q yet and found no open PR from its branch %q; if you just opened one, run %s with that PR's URL", worker.ID, branch, retry)
	}
	return fmt.Sprintf("Orchestrator is not tracking an open PR for worker %q yet; if you just opened one, run %s with that PR's URL", worker.ID, retry)
}

// headHasReview reports whether any reviewer has a running or completed pass
// on the PR head. Failed and cancelled passes never produced a review.
func headHasReview(runs []domain.ReviewRun, prURL, targetSHA string) bool {
	for _, run := range runs {
		if run.PRURL != prURL || run.TargetSHA != targetSHA {
			continue
		}
		if run.Status.IsActive() || run.Verdict == domain.VerdictApproved || run.Verdict == domain.VerdictChangesRequested {
			return true
		}
	}
	return false
}

func headRunningForHarness(runs []domain.ReviewRun, prURL, targetSHA string, harness domain.ReviewerHarness) bool {
	for _, run := range runs {
		if run.PRURL == prURL && run.TargetSHA == targetSHA && run.Status.IsActive() && (run.Harness == harness || run.Harness == "") {
			return true
		}
	}
	return false
}

// nothingToReviewError explains why a trigger that asked not to reuse silently
// started nothing. It names the first reviewable PR head, so the caller sees
// which commit is already covered and what to do next. noOpenPR, when set,
// explains a session whose tracked PRs are all closed or merged.
func nothingToReviewError(reviews []PRReviewState, runs []domain.ReviewRun, harness domain.ReviewerHarness, rerun bool, noOpenPR string) error {
	for _, review := range reviews {
		if review.Status == ReviewStateIneligible {
			continue
		}
		sha := shortSHA(review.TargetSHA)
		if rerun {
			return errors.Errorf("%w: %s is already reviewing PR #%d head %s; wait for it, cancel it with `ao review cancel`, or choose another reviewer with --agent", ErrReviewAlreadyRunning, harness, review.PRNumber, sha)
		}
		for _, run := range runs {
			if run.PRURL == review.PRURL && run.TargetSHA == review.TargetSHA && run.Status.IsActive() {
				return errors.Errorf("%w: %s is already reviewing PR #%d head %s; wait for its result, or pass --rerun to add another reviewer", ErrReviewAlreadyRunning, run.Harness, review.PRNumber, sha)
			}
		}
		verdict := "reviewed"
		if review.LatestRun != nil && review.LatestRun.Verdict != domain.VerdictNone {
			verdict = string(review.LatestRun.Verdict)
		}
		return errors.Errorf("%w: PR #%d head %s was already reviewed (%s); push new commits, or pass --rerun to review this commit again. If you just pushed, wait a few seconds and run it again", ErrHeadAlreadyReviewed, review.PRNumber, sha, verdict)
	}
	if noOpenPR != "" {
		return errors.Errorf("%w: %s", ErrInvalid, noOpenPR)
	}
	return errors.Errorf("%w: no open PR head to review", ErrInvalid)
}

// hasOpenPR reports whether any of prs is neither closed nor merged.
func hasOpenPR(prs []domain.PullRequest) bool {
	for _, pr := range prs {
		if !pr.Merged && !pr.Closed {
			return true
		}
	}
	return false
}

func shortSHA(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}

// SwitchReviewer serializes reviewer preference changes with trigger/restore
// and returns the authoritative post-switch review state.
func (e *Engine) SwitchReviewer(
	ctx stdctx.Context,
	workerID domain.SessionID,
	harness domain.ReviewerHarness,
	config domain.AgentConfig,
) (SessionReviews, error) {
	if workerID == "" {
		return SessionReviews{}, errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if harness != "" && !harness.IsKnown() {
		return SessionReviews{}, errors.Errorf("%w: unknown reviewer harness %q", ErrInvalid, harness)
	}
	if err := config.Validate(); err != nil {
		return SessionReviews{}, errors.Errorf("%w: reviewer config: %w", ErrInvalid, err)
	}
	if err := e.waitForChatRecovery(ctx); err != nil {
		return SessionReviews{}, err
	}
	unlock := e.lockWorker(workerID)
	defer unlock()

	worker, ok, err := e.sessions.GetSession(ctx, workerID)
	if err != nil {
		return SessionReviews{}, err
	}
	if !ok {
		return SessionReviews{}, errors.Errorf("%w: worker session %q", ErrNotFound, workerID)
	}
	previousSelected, previousConfig, err := e.reviewerSelection(ctx, worker)
	if err != nil {
		return SessionReviews{}, err
	}
	if ok, err := e.store.SetSessionReviewerConfig(ctx, workerID, harness, config, e.clock()); err != nil {
		return SessionReviews{}, err
	} else if !ok {
		return SessionReviews{}, errors.Errorf("%w: worker session %q", ErrNotFound, workerID)
	}
	worker.ReviewerHarness = harness
	worker.ReviewerConfig = config
	selected, selectedConfig, err := e.reviewerSelection(ctx, worker)
	if err != nil {
		return SessionReviews{}, err
	}
	reviewRows, err := e.store.ListReviewsBySession(ctx, workerID)
	if err != nil {
		return SessionReviews{}, err
	}
	if err := e.destroyOtherReviewerHandles(ctx, workerID, selected, reviewRows); err != nil {
		return SessionReviews{}, err
	}
	if previousSelected == selected && previousConfig != selectedConfig {
		if err := e.resetReviewerRuntimeLocked(ctx, workerID, selected); err != nil {
			return SessionReviews{}, err
		}
	}
	for _, row := range reviewRows {
		if row.Harness != selected || !row.IsArchived {
			continue
		}
		row.IsArchived = false
		row.UpdatedAt = e.clock()
		// Preserve the stored native session, which a config reset may have cleared.
		row.AgentSessionID = ""
		if err := e.store.UpsertReview(ctx, row); err != nil {
			return SessionReviews{}, err
		}
		break
	}
	if _, err := e.restoreReviewerLocked(ctx, workerID, worker, selected, selectedConfig); err != nil {
		return SessionReviews{}, err
	}
	return e.listLocked(ctx, workerID, selected, nil)
}

// launchedModel returns the model the reviewer's current launch started
// with: the one recorded on that launch's earliest run. Later runs a kept pane
// serves record the same model, and a launch's native session keeps it.
// ok is false when no run of the current launch is known.
func launchedModel(runs []domain.ReviewRun, harness domain.ReviewerHarness, launchID string) (string, bool) {
	launchID = strings.TrimSpace(launchID)
	if launchID == "" {
		return "", false
	}
	var first *domain.ReviewRun
	for i := range runs {
		run := &runs[i]
		if run.Harness != harness || strings.TrimSpace(run.LaunchID) != launchID {
			continue
		}
		if first == nil || run.CreatedAt.Before(first.CreatedAt) {
			first = run
		}
	}
	if first == nil {
		return "", false
	}
	return strings.TrimSpace(first.ReviewerModel), true
}

func reviewerPaneReusable(reviewRow domain.Review, hadRunningReviewer bool) bool {
	if strings.TrimSpace(reviewRow.AgentSessionID) != "" {
		return true
	}
	return hadRunningReviewer
}

// otherRunsServedBy returns harness's running or launching passes served by
// launchID, other than those already in skip.
func otherRunsServedBy(runs []domain.ReviewRun, harness domain.ReviewerHarness, launchID string, skip []domain.ReviewRun) []domain.ReviewRun {
	if strings.TrimSpace(launchID) == "" {
		return nil
	}
	skipped := make(map[string]bool, len(skip))
	for _, run := range skip {
		skipped[run.ID] = true
	}
	var served []domain.ReviewRun
	for _, run := range runs {
		if (run.Harness != harness && run.Harness != "") || run.LaunchID != launchID || skipped[run.ID] {
			continue
		}
		if run.Status == domain.ReviewRunRunning || run.Status == domain.ReviewRunLaunching {
			served = append(served, run)
		}
	}
	return served
}

type launchPolicyChecker interface {
	PolicyCurrent(ctx stdctx.Context, harness domain.ReviewerHarness, handleID, launchID string) bool
}

func (e *Engine) launcherPolicyCurrent(ctx stdctx.Context, harness domain.ReviewerHarness, handleID, launchID string) bool {
	checker, ok := e.launcher.(launchPolicyChecker)
	if !ok {
		return true
	}
	return checker.PolicyCurrent(ctx, harness, handleID, launchID)
}

func reviewRunsCancellingForHarness(runs []domain.ReviewRun, harness domain.ReviewerHarness) bool {
	for _, run := range runs {
		if (run.Harness == harness || run.Harness == "") && run.Status == domain.ReviewRunCancelling {
			return true
		}
	}
	return false
}

// HasRunningRun reports whether the harness has an active pass on any head,
// including legacy runs with no recorded harness.
func HasRunningRun(runs []domain.ReviewRun, harness domain.ReviewerHarness) bool {
	for _, run := range runs {
		if (run.Harness == harness || run.Harness == "") && run.Status.IsActive() {
			return true
		}
	}
	return false
}

func (e *Engine) destroyOtherReviewerHandles(ctx stdctx.Context, workerID domain.SessionID, selected domain.ReviewerHarness, reviews []domain.Review) error {
	for _, review := range reviews {
		if review.Harness == selected || review.ReviewerHandleID == "" {
			continue
		}
		if err := e.launcher.Destroy(ctx, review.ReviewerHandleID); err != nil {
			return err
		}
		if err := e.store.ClearReviewerHandleByHarness(ctx, workerID, review.Harness); err != nil {
			return err
		}
		// Switching reviewer is a person's choice and the pane is gone, so the
		// stop is confirmed.
		if err := e.endReviewerRuns(ctx, workerID, &review.Harness, endAsCancelled(domain.ReviewCancelledByUser)); err != nil {
			return err
		}
	}
	return nil
}

// destroyIdleOtherReviewerHandles releases other reviewers' panes that have no
// running pass, while leaving any reviewer that is still working alone.
func (e *Engine) destroyIdleOtherReviewerHandles(ctx stdctx.Context, workerID domain.SessionID, selected domain.ReviewerHarness, reviews []domain.Review, runs []domain.ReviewRun) error {
	idle := make([]domain.Review, 0, len(reviews))
	for _, review := range reviews {
		if review.Harness != selected && !reviewRunsContainRunningForReview(runs, review) {
			idle = append(idle, review)
		}
	}
	return e.destroyOtherReviewerHandles(ctx, workerID, selected, idle)
}

func reviewRunsContainRunningForReview(runs []domain.ReviewRun, review domain.Review) bool {
	for _, run := range runs {
		if run.Status.IsActive() && (run.ReviewID == review.ID || run.Harness == review.Harness) {
			return true
		}
	}
	return false
}

func (e *Engine) resetReviewerRuntimeLocked(ctx stdctx.Context, workerID domain.SessionID, harness domain.ReviewerHarness) error {
	review, ok, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, harness)
	if err != nil || !ok {
		return err
	}
	if review.ReviewerHandleID != "" {
		if err := e.launcher.Destroy(ctx, review.ReviewerHandleID); err != nil {
			return err
		}
		if err := e.store.ClearReviewerHandleByHarness(ctx, workerID, harness); err != nil {
			return err
		}
	}
	if _, err := e.store.UpdateReviewAgentSessionID(ctx, review.ID, ""); err != nil {
		return err
	}
	return nil
}

// RestoreReviewer relaunches the reviewer terminal for a restored worker when
// that worker already has review history. It does not create review_run rows or
// start a review; explicit trigger remains the only path that starts review
// work.
func (e *Engine) RestoreReviewer(ctx stdctx.Context, workerID domain.SessionID) (RestoreReviewerResult, error) {
	if workerID == "" {
		return RestoreReviewerResult{}, errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if err := e.waitForChatRecovery(ctx); err != nil {
		return RestoreReviewerResult{}, err
	}
	unlock := e.lockWorker(workerID)
	defer unlock()
	worker, ok, err := e.sessions.GetSession(ctx, workerID)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	if !ok {
		return RestoreReviewerResult{}, errors.Errorf("%w: worker session %q", ErrNotFound, workerID)
	}
	if worker.IsTerminated || worker.Metadata.WorkspacePath == "" {
		return RestoreReviewerResult{}, nil
	}
	harness, config, err := e.reviewerSelection(ctx, worker)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	return e.restoreReviewerLocked(ctx, workerID, worker, harness, config)
}

// RecoverChatReviewers restores each durable chat reviewer by its persisted
// review row. It must not re-resolve the worker's current reviewer preference:
// that preference may have changed since this particular reviewer started.
func (e *Engine) RecoverChatReviewers(ctx stdctx.Context) error {
	reviews, err := e.store.ListRecoverableChatReviews(ctx)
	if err != nil {
		return err
	}
	var recoveryErrors []error
	for _, review := range reviews {
		if _, restoreErr := e.restoreRecoverableChatReviewer(ctx, review); restoreErr != nil {
			if _, recordErr := e.store.RecordReviewChatControllerError(ctx, review.ID, restoreErr.Error(), e.clock()); recordErr != nil {
				recoveryErrors = append(recoveryErrors, errors.Errorf("record reviewer %s recovery error: %w", review.ID, recordErr))
			}
			recoveryErrors = append(recoveryErrors, errors.Errorf("recover reviewer %s: %w", review.ID, restoreErr))
		}
	}
	return errors.Join(recoveryErrors...)
}

func (e *Engine) restoreRecoverableChatReviewer(ctx stdctx.Context, review domain.Review) (RestoreReviewerResult, error) {
	unlock := e.lockWorker(review.SessionID)
	defer unlock()
	current, exists, err := e.store.GetReviewBySessionAndHarness(ctx, review.SessionID, review.Harness)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	if !exists || current.ID != review.ID || current.IsArchived {
		return RestoreReviewerResult{}, nil
	}
	review = current
	worker, ok, err := e.sessions.GetSession(ctx, review.SessionID)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	if !ok {
		return RestoreReviewerResult{}, errors.Errorf("%w: worker session %q", ErrNotFound, review.SessionID)
	}
	if worker.IsTerminated || worker.Metadata.WorkspacePath == "" {
		return RestoreReviewerResult{}, nil
	}
	runs, err := e.store.ListReviewRunsBySession(ctx, review.SessionID)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	return e.restorePersistedChatReviewerLocked(ctx, worker, review, reviewRunsForReview(runs, review.ID))
}

func (e *Engine) restorePersistedChatReviewerLocked(ctx stdctx.Context, worker domain.SessionRecord, review domain.Review, previousRuns []domain.ReviewRun) (RestoreReviewerResult, error) {
	if review.ReviewerHandleID != "" {
		alive, err := e.launcher.Alive(ctx, review.ReviewerHandleID, review.ReviewerLaunchID)
		if err != nil {
			return RestoreReviewerResult{}, err
		}
		if alive {
			return RestoreReviewerResult{ReviewerHandleID: review.ReviewerHandleID}, nil
		}
	}
	checkout, checkoutRunID, err := e.restoreWorkspaceReviewer(ctx, worker, review, previousRuns)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	if review.InterfaceMode == domain.ReviewerInterfaceChat && e.launcher.InterfaceMode(review.Harness) != domain.ReviewerInterfaceChat {
		if err := e.stopReviewChatWork(ctx, review); err != nil {
			return RestoreReviewerResult{}, err
		}
		if err := e.endReviewerRuns(ctx, worker.ID, &review.Harness, endAsFailed(domain.ReviewFailureProcessExited)); err != nil {
			return RestoreReviewerResult{}, err
		}
		if err := e.setReviewerInterfaceMode(ctx, review.ID, domain.ReviewerInterfaceTUI, e.clock()); err != nil {
			return RestoreReviewerResult{}, err
		}
		if _, err := e.store.UpdateReviewAgentSessionID(ctx, review.ID, ""); err != nil {
			return RestoreReviewerResult{}, err
		}
		review.InterfaceMode = domain.ReviewerInterfaceTUI
		review.AgentSessionID = ""
		review.ProviderConversationID = ""
	}
	launchID := e.newID()
	projectEnv, err := e.projectEnv(ctx, worker.ProjectID)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	releaseHarness, err := e.beginHarnessUse(review.Harness)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	defer releaseHarness()
	launch, err := e.launcher.RestoreTerminal(ctx, LaunchSpec{ReviewSessionID: review.ID, LaunchID: launchID, WorkerID: worker.ID, ProjectID: worker.ProjectID, ProjectEnv: projectEnv, Harness: review.Harness, WorkspacePath: checkout, AgentSessionID: review.AgentSessionID, ProviderConversationID: review.ProviderConversationID, PreviousRuns: previousRuns, InterfaceMode: review.InterfaceMode})
	if err != nil {
		return RestoreReviewerResult{}, errors.Join(errors.Errorf("restore reviewer: %w", err), e.destroyFailedLaunch(ctx, launch.HandleID))
	}
	agentSessionID := review.AgentSessionID
	if launch.AgentSessionID != "" {
		agentSessionID = launch.AgentSessionID
	}
	if _, err := e.upsertReview(ctx, worker, review.Harness, launch.HandleID, agentSessionID, launch.LaunchID, checkoutRunID, "", e.clock()); err != nil {
		_ = e.launcher.Destroy(ctx, launch.HandleID)
		return RestoreReviewerResult{}, err
	}
	return RestoreReviewerResult{ReviewerHandleID: launch.HandleID, Restored: true}, nil
}

func (e *Engine) restoreReviewerLocked(
	ctx stdctx.Context,
	workerID domain.SessionID,
	worker domain.SessionRecord,
	harness domain.ReviewerHarness,
	config domain.AgentConfig,
) (RestoreReviewerResult, error) {
	reviewRows, err := e.store.ListReviewsBySession(ctx, workerID)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	runs, err := e.store.ListReviewRunsBySession(ctx, workerID)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	// Restoring the selected reviewer must not cancel another reviewer that is
	// still running alongside it; only idle panes of other reviewers go. One
	// whose pane did not survive cannot finish, so its passes are cancelled
	// rather than left looking like a review still in progress.
	if err := e.destroyIdleOtherReviewerHandles(ctx, workerID, harness, reviewRows, runs); err != nil {
		return RestoreReviewerResult{}, err
	}
	// A reviewer whose pane did not survive cannot finish its passes; settle
	// them now rather than leave them looking like a review in progress.
	if settled, err := e.evaluateSessionLocked(ctx, workerID); err != nil {
		return RestoreReviewerResult{}, err
	} else if settled {
		if runs, err = e.store.ListReviewRunsBySession(ctx, workerID); err != nil {
			return RestoreReviewerResult{}, err
		}
	}
	reviewRow, hasReview, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, harness)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	if hasReview && reviewRow.IsArchived {
		return RestoreReviewerResult{}, nil
	}
	previousRuns := reviewRunsForHarness(runs, harness)
	if !hasReview && len(previousRuns) == 0 {
		return RestoreReviewerResult{}, nil
	}
	if hasReview && reviewRow.ReviewerHandleID != "" {
		alive, err := e.launcher.Alive(ctx, reviewRow.ReviewerHandleID, reviewRow.ReviewerLaunchID)
		if err != nil {
			return RestoreReviewerResult{}, err
		}
		if alive {
			return RestoreReviewerResult{ReviewerHandleID: reviewRow.ReviewerHandleID, Restored: false}, nil
		}
	}
	var checkoutRuns []domain.ReviewRun
	if hasReview {
		checkoutRuns = reviewRunsForReview(previousRuns, reviewRow.ID)
	}
	checkout, checkoutRunID, err := e.restoreWorkspaceReviewer(ctx, worker, reviewRow, checkoutRuns)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	agentSessionID := ""
	if hasReview {
		agentSessionID = reviewRow.AgentSessionID
	} else {
		reviewRow, err = e.upsertReview(ctx, worker, harness, "", "", "", "", domain.ActivityIdle, e.clock())
		if err != nil {
			return RestoreReviewerResult{}, err
		}
	}
	launchID := e.newID()
	// A reviewer being relaunched is no longer "exited". Clear that before the
	// launch so clients stop offering Restore for a reviewer that is back, while
	// state the new process reports through its hooks during launch still wins
	// (the finalizing upsert below preserves it).
	restoredActivity := domain.ActivityState("")
	wasExited := reviewRow.ReviewerActivityState == domain.ActivityExited
	if wasExited {
		restoredActivity = domain.ActivityIdle
	}
	reviewRow, err = e.upsertReview(ctx, worker, harness, reviewRow.ReviewerHandleID, agentSessionID, launchID, checkoutRunID, restoredActivity, e.clock())
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	if !hasReview {
		reviewRow.InterfaceMode = e.launcher.InterfaceMode(harness)
		if err := e.setReviewerInterfaceMode(ctx, reviewRow.ID, reviewRow.InterfaceMode, e.clock()); err != nil {
			return RestoreReviewerResult{}, err
		}
	} else if reviewRow.InterfaceMode == domain.ReviewerInterfaceChat && e.launcher.InterfaceMode(harness) != domain.ReviewerInterfaceChat {
		if err := e.stopReviewChatWork(ctx, reviewRow); err != nil {
			return RestoreReviewerResult{}, err
		}
		if err := e.endReviewerRuns(ctx, worker.ID, &harness, endAsFailed(domain.ReviewFailureProcessExited)); err != nil {
			return RestoreReviewerResult{}, err
		}
		if err := e.setReviewerInterfaceMode(ctx, reviewRow.ID, domain.ReviewerInterfaceTUI, e.clock()); err != nil {
			return RestoreReviewerResult{}, err
		}
		if _, err := e.store.UpdateReviewAgentSessionID(ctx, reviewRow.ID, ""); err != nil {
			return RestoreReviewerResult{}, err
		}
		reviewRow.InterfaceMode = domain.ReviewerInterfaceTUI
		reviewRow.AgentSessionID = ""
		reviewRow.ProviderConversationID = ""
		agentSessionID = ""
	}
	projectEnv, err := e.projectEnv(ctx, worker.ProjectID)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	releaseHarness, err := e.beginHarnessUse(harness)
	if err != nil {
		return RestoreReviewerResult{}, err
	}
	defer releaseHarness()
	launch, err := e.launcher.RestoreTerminal(ctx, LaunchSpec{
		ReviewSessionID:        reviewRow.ID,
		LaunchID:               launchID,
		WorkerID:               worker.ID,
		ProjectID:              worker.ProjectID,
		ProjectEnv:             projectEnv,
		Harness:                harness,
		AgentConfig:            config,
		WorkspacePath:          checkout,
		AgentSessionID:         agentSessionID,
		ProviderConversationID: reviewRow.ProviderConversationID,
		RequireNativeHistory:   harness == domain.ReviewerCodex && strings.TrimSpace(agentSessionID) != "",
		PreviousRuns:           previousRuns,
		InterfaceMode:          reviewRow.InterfaceMode,
	})
	if err != nil {
		restoreErr := errors.Join(errors.Errorf("restore reviewer: %w", err), e.destroyFailedLaunch(ctx, launch.HandleID))
		if wasExited {
			// The relaunch failed, so the reviewer is still gone.
			if _, markErr := e.upsertReview(ctx, worker, harness, reviewRow.ReviewerHandleID, agentSessionID, launchID, "", domain.ActivityExited, e.clock()); markErr != nil {
				restoreErr = errors.Join(restoreErr, markErr)
			}
		}
		if failErr := e.failRuns(ctx, previousRuns, domain.ReviewFailureProcessExited, restoreErr); failErr != nil {
			return RestoreReviewerResult{}, errors.Join(restoreErr, failErr)
		}
		return RestoreReviewerResult{}, restoreErr
	}
	if !launch.NativeResumed {
		reason := errors.New("reviewer native conversation was unavailable during restore; retry the review")
		if err := e.failRuns(ctx, previousRuns, domain.ReviewFailureProcessExited, reason); err != nil {
			_ = e.launcher.Destroy(ctx, launch.HandleID)
			return RestoreReviewerResult{}, err
		}
	}
	if launch.AgentSessionID != "" {
		agentSessionID = launch.AgentSessionID
	}
	if _, err := e.upsertReview(ctx, worker, harness, launch.HandleID, agentSessionID, launch.LaunchID, "", "", e.clock()); err != nil {
		_ = e.launcher.Destroy(ctx, launch.HandleID)
		return RestoreReviewerResult{}, err
	}
	return RestoreReviewerResult{ReviewerHandleID: launch.HandleID, Restored: true}, nil
}

func (e *Engine) destroyFailedLaunch(ctx stdctx.Context, handleID string) error {
	if handleID == "" {
		return nil
	}
	cleanupCtx, cancel := stdctx.WithTimeout(stdctx.WithoutCancel(ctx), 15*time.Second)
	defer cancel()
	if err := e.launcher.Destroy(cleanupCtx, handleID); err != nil {
		return errors.Errorf("cleanup failed reviewer launch: %w", err)
	}
	return nil
}

// TeardownReviewerTerminal destroys reviewer panes before shutdown removes the
// worker worktree, but preserves review rows and native agent session ids so
// worker restore can recreate the reviewer terminal later.
func (e *Engine) TeardownReviewerTerminal(ctx stdctx.Context, workerID domain.SessionID) error {
	if workerID == "" {
		return errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if err := e.waitForChatRecovery(ctx); err != nil {
		return err
	}
	unlock := e.lockWorker(workerID)
	defer unlock()
	reviews, err := e.store.ListReviewsBySession(ctx, workerID)
	if err != nil {
		return err
	}
	for _, review := range reviews {
		if review.ReviewerHandleID == "" {
			continue
		}
		if err := e.launcher.Destroy(ctx, review.ReviewerHandleID); err != nil {
			return err
		}
	}
	if len(reviews) > 0 {
		if err := e.store.ClearReviewerHandle(ctx, workerID); err != nil {
			return err
		}
	}
	// The panes are gone, so no pass of theirs can finish. Restore relaunches
	// an idle reviewer; it never resumes a pass.
	return e.endReviewerRuns(ctx, workerID, nil, endAsCancelled(domain.ReviewCancelledByWorkerLifecycle))
}

func autoReviewHeadBlocked(runs []domain.ReviewRun, prURL, targetSHA string, harness domain.ReviewerHarness) bool {
	failedAutoRuns := 0
	for _, run := range runs {
		if run.PRURL != prURL || run.TargetSHA != targetSHA || (run.Harness != harness && run.Harness != "") {
			continue
		}
		if run.Status.IsActive() || run.Status == domain.ReviewRunCancelled || run.Verdict == domain.VerdictApproved || run.Verdict == domain.VerdictChangesRequested {
			return true
		}
		if run.Status == domain.ReviewRunFailed && !run.FailureReason.AutoRetryable() {
			return true
		}
		if run.Status == domain.ReviewRunFailed && run.TriggerSource == domain.ReviewTriggerAuto {
			failedAutoRuns++
			if failedAutoRuns >= autoReviewFailedRetryLimit {
				return true
			}
		}
	}
	return false
}

func reviewRunsForHarness(runs []domain.ReviewRun, harness domain.ReviewerHarness) []domain.ReviewRun {
	out := make([]domain.ReviewRun, 0, len(runs))
	for _, run := range runs {
		if run.Harness == harness {
			out = append(out, run)
		}
	}
	return out
}

func reviewRunsForReview(runs []domain.ReviewRun, reviewID string) []domain.ReviewRun {
	out := make([]domain.ReviewRun, 0, len(runs))
	for _, run := range runs {
		if run.ReviewID == reviewID {
			out = append(out, run)
		}
	}
	return out
}

func reviewLaunchSpec(
	worker domain.SessionRecord,
	harness domain.ReviewerHarness,
	config domain.AgentConfig,
	reviewerRules string,
	run domain.ReviewRun,
	queue []ports.ReviewTask,
	index int,
	agentSessionID string,
	launchID string,
) LaunchSpec {
	return LaunchSpec{
		RunID:           run.ID,
		BatchID:         run.BatchID,
		ReviewSessionID: run.ReviewID,
		LaunchID:        launchID,
		WorkerID:        worker.ID,
		ProjectID:       worker.ProjectID,
		ReviewerRules:   reviewerRules,
		Harness:         harness,
		AgentConfig:     config,
		WorkspacePath:   worker.Metadata.WorkspacePath,
		AgentSessionID:  agentSessionID,
		PreviousRuns:    nil,
		PRURL:           run.PRURL,
		TargetSHA:       run.TargetSHA,
		ReviewQueue:     queue,
		ReviewIndex:     index,
	}
}

func reviewQueue(runs []domain.ReviewRun) []ports.ReviewTask {
	queue := make([]ports.ReviewTask, 0, len(runs))
	for _, run := range runs {
		queue = append(queue, ports.ReviewTask{
			RunID:     run.ID,
			PRURL:     run.PRURL,
			TargetSHA: run.TargetSHA,
		})
	}
	return queue
}

// secondOpinionWanted reports whether an explicit manual override makes an
// otherwise up-to-date PR worth running again. A config-only override (for
// example, picking a model under the same harness) always requests another
// pass. A harness-only override only does so when it actually changes the
// reviewer whose pass is currently authoritative; re-picking the same harness
// must still reuse. That remains true even while another harness is already
// running: a different reviewer is a second opinion, not a restart. Legacy
// runs may have an empty harness, which means "the same resolved harness as
// today" for this comparison.
func secondOpinionWanted(state PRReviewState, hasHarnessOverride, hasConfigOverride bool, harness domain.ReviewerHarness) bool {
	if state.Status == ReviewStateIneligible {
		return false
	}
	if state.LatestRun == nil {
		return false
	}
	if hasConfigOverride {
		return true
	}
	if !hasHarnessOverride {
		return false
	}
	latestHarness := state.LatestRun.Harness
	if latestHarness == "" {
		latestHarness = harness
	}
	return latestHarness != harness
}

func replaceReviewLatestRun(reviews []PRReviewState, prURL, targetSHA string, run domain.ReviewRun) []PRReviewState {
	for i := range reviews {
		if reviews[i].PRURL == prURL && reviews[i].TargetSHA == targetSHA {
			reviews[i].LatestRun = &run
			if run.Status.IsActive() {
				reviews[i].Status = ReviewStateRunning
			}
			break
		}
	}
	return reviews
}

func firstReusableRun(reviews []PRReviewState) domain.ReviewRun {
	// Legacy compatibility only: in the multi-PR model the authoritative state
	// is Reviews. When no run is created, this field is just a best-effort
	// non-empty run for older clients.
	for _, review := range reviews {
		if review.LatestRun != nil {
			return *review.LatestRun
		}
	}
	return domain.ReviewRun{}
}

// List returns a worker's review state: the live reviewer handle and its passes.
func (e *Engine) List(ctx stdctx.Context, workerID domain.SessionID) (SessionReviews, error) {
	if workerID == "" {
		return SessionReviews{}, errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if err := e.waitForChatRecovery(ctx); err != nil {
		return SessionReviews{}, err
	}
	unlock := e.lockWorker(workerID)
	defer unlock()

	worker, ok, err := e.sessions.GetSession(ctx, workerID)
	if err != nil {
		return SessionReviews{}, err
	}
	if !ok {
		return SessionReviews{}, errors.Errorf("%w: worker session %q", ErrNotFound, workerID)
	}
	selectedHarness, _, err := e.reviewerSelection(ctx, worker)
	if err != nil {
		return SessionReviews{}, err
	}
	harnesses, err := e.multiReviewerHarnesses(ctx, worker)
	if err != nil {
		return SessionReviews{}, err
	}
	res, err := e.listLocked(ctx, workerID, selectedHarness, harnesses)
	if err != nil {
		return SessionReviews{}, err
	}
	if len(harnesses) > 1 {
		prs, err := e.prs.ListPRsBySession(ctx, workerID)
		if err != nil {
			return SessionReviews{}, err
		}
		res.Reviews = PlanReviewers(prs, res.Runs, harnesses)
	}
	return res, nil
}

func (e *Engine) listLocked(ctx stdctx.Context, workerID domain.SessionID, selectedHarness domain.ReviewerHarness, configured []domain.ReviewerHarness) (SessionReviews, error) {
	// List never repairs state itself. It lets the run lifecycle settle this
	// session first so a poll never shows a run the next tick would end.
	if _, err := e.evaluateSessionLocked(ctx, workerID); err != nil {
		return SessionReviews{}, err
	}
	runs, err := e.store.ListReviewRunsBySession(ctx, workerID)
	if err != nil {
		return SessionReviews{}, err
	}
	var reviewRow domain.Review
	reviewerHarness := selectedHarness
	if review, ok, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, selectedHarness); err != nil {
		return SessionReviews{}, err
	} else if ok {
		reviewRow = review
		reviewerHarness = review.Harness
	} else if review, ok, err := e.store.GetReviewBySession(ctx, workerID); err != nil {
		return SessionReviews{}, err
	} else if ok {
		reviewRow = review
		reviewerHarness = review.Harness
	}
	reviewRows, err := e.store.ListReviewsBySession(ctx, workerID)
	if err != nil {
		return SessionReviews{}, err
	}
	// A pass-only override reviewer retires once its runs are terminal: the
	// --agent flag documents "for this pass only", so a temporary reviewer must
	// not linger in the pane forever (#6862). The session's selected reviewer,
	// every reviewer configured alongside it, and any reviewer with an active pass always stay. A live idle pane is
	// destroyed with the row: retiring the record alone would orphan the
	// reviewer process.
	for i := range reviewRows {
		row := reviewRows[i]
		if row.IsArchived || row.Harness == selectedHarness || slices.Contains(configured, row.Harness) {
			continue
		}
		if reviewRunsContainRunningForReview(runs, row) {
			continue
		}
		if handle := reviewerProbeHandle(row); handle != "" {
			if err := e.launcher.Destroy(ctx, handle); err != nil {
				return SessionReviews{}, errors.Errorf("retire reviewer %s: %w", row.ID, err)
			}
		}
		retired := row
		retired.IsArchived = true
		retired.ReviewerHandleID = ""
		retired.ReviewerLaunchID = ""
		retired.ControllerGeneration = ""
		retired.ReviewerActivityState = domain.ActivityExited
		if _, err := e.store.RestoreReviewLaunchState(ctx, retired, e.clock()); err != nil {
			return SessionReviews{}, err
		}
		if row.ID == reviewRow.ID {
			reviewRow = retired
		} else {
			reviewRows[i] = retired
		}
	}
	if reviewRow.IsArchived {
		reviewerHarness = selectedHarness
	}
	active := []domain.ReviewerSurface{}
	if reviewerRowActive(reviewRow, runs) {
		active = append(active, reviewerSurface(reviewRow))
	}
	for i := range reviewRows {
		other := reviewRows[i]
		if other.ID == reviewRow.ID {
			continue
		}
		if reviewerRowActive(other, runs) {
			active = append(active, reviewerSurface(other))
		}
	}
	prs, err := e.prs.ListPRsBySession(ctx, workerID)
	if err != nil {
		return SessionReviews{}, err
	}
	return SessionReviews{
		ReviewerHandleID:      legacyReviewerHandle(reviewRow),
		ReviewerHarness:       reviewerHarness,
		ReviewerActivityState: reviewRow.ReviewerActivityState,
		Runs:                  runs,
		Reviews:               Plan(prs, runs),
		ReviewerSurface:       reviewerSurface(reviewRow),
		ActiveReviewers:       active,
	}, nil
}

// reviewerRowActive reports whether a reviewer has a pane to open or a pass
// still running. An archived reviewer is retired and never listed as active.
func reviewerRowActive(review domain.Review, runs []domain.ReviewRun) bool {
	if review.ID == "" || review.IsArchived {
		return false
	}
	if review.ReviewerHandleID != "" && review.ReviewerActivityState != domain.ActivityExited {
		return true
	}
	for _, run := range runs {
		if run.ReviewID == review.ID && run.Status.IsActive() {
			return true
		}
	}
	return false
}

func reviewerSurface(review domain.Review) domain.ReviewerSurface {
	if review.ID == "" || review.IsArchived {
		return domain.ReviewerSurface{}
	}
	handleID := review.ReviewerHandleID
	if review.InterfaceMode == domain.ReviewerInterfaceChat {
		handleID = ""
	}
	return domain.ReviewerSurface{
		Mode: review.InterfaceMode, ReviewID: review.ID, Harness: review.Harness,
		HandleID: handleID, ControllerError: review.ControllerError,
	}
}

func legacyReviewerHandle(review domain.Review) string {
	if review.IsArchived || review.InterfaceMode == domain.ReviewerInterfaceChat {
		return ""
	}
	return review.ReviewerHandleID
}

// Cancel asks every reviewer working for a worker to stop. Runs that never
// reached a reviewer are cancelled at once; the rest move to cancelling and
// become cancelled once the stop is confirmed, inline when it already is,
// otherwise by the next reaper pass (which force-kills a reviewer that ignores
// the interrupt for longer than its cancel timeout).
func (e *Engine) Cancel(ctx stdctx.Context, workerID domain.SessionID) (CancelResult, error) {
	if workerID == "" {
		return CancelResult{}, errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	// Recorded before reading any run, so a multi-reviewer trigger that starts
	// a reviewer this call cannot see still learns of the cancel and stops it.
	e.noteCancel(workerID)
	if err := e.waitForChatRecovery(ctx); err != nil {
		return CancelResult{}, err
	}
	worker, ok, err := e.sessions.GetSession(ctx, workerID)
	if err != nil {
		return CancelResult{}, err
	}
	if !ok {
		return CancelResult{}, errors.Errorf("%w: worker session %q", ErrNotFound, workerID)
	}
	harness, _, err := e.reviewerSelection(ctx, worker)
	if err != nil {
		return CancelResult{}, err
	}
	multiHarnesses, err := e.multiReviewerHarnesses(ctx, worker)
	if err != nil {
		return CancelResult{}, err
	}
	active, err := e.store.ListActiveReviewRunsBySession(ctx, workerID)
	if err != nil {
		return CancelResult{}, err
	}
	running := make([]domain.ReviewRun, 0, len(active))
	for _, run := range active {
		if reviewRunInFlight(run.Status) {
			running = append(running, run)
		}
	}
	if len(running) == 0 {
		review, ok, err := e.currentReviewForSession(ctx, workerID, harness)
		if err != nil {
			return CancelResult{}, err
		}
		handle := ""
		if ok {
			handle = review.ReviewerHandleID
		}
		prs, err := e.prs.ListPRsBySession(ctx, workerID)
		if err != nil {
			return CancelResult{}, err
		}
		runs, err := e.store.ListReviewRunsBySession(ctx, workerID)
		if err != nil {
			return CancelResult{}, err
		}
		return CancelResult{ReviewerHandleID: handle, Reviews: PlanReviewers(prs, runs, multiHarnesses)}, nil
	}
	// Several reviewers may be running on this worker at once; cancel stops
	// all of them. The selected reviewer is cancelled first and its handle is
	// the one reported, so single-reviewer clients see what they did before.
	reviewers, err := e.runningReviewersForCancel(ctx, workerID, harness, running)
	if err != nil {
		return CancelResult{}, err
	}
	now := e.clock()
	interrupted := make(map[domain.ReviewerHarness]domain.Review, len(reviewers))
	for _, review := range reviewers {
		if err := e.launcher.Cancel(ctx, review.ReviewerHandleID, review.Harness); err != nil {
			alive, aliveErr := e.launcher.Alive(ctx, review.ReviewerHandleID, review.ReviewerLaunchID)
			if aliveErr != nil || alive {
				return CancelResult{}, err
			}
		}
		interrupted[review.Harness] = review
	}
	primaryHandle := ""
	if len(reviewers) > 0 {
		primaryHandle = reviewers[0].ReviewerHandleID
	}
	for _, run := range running {
		review, hasReviewer := interrupted[run.Harness]
		if run.Harness == "" && len(reviewers) > 0 {
			// Legacy rows have no harness; they belong to the reported reviewer.
			review, hasReviewer = reviewers[0], true
		}
		if err := e.cancelRun(ctx, run, review, hasReviewer, now); err != nil {
			return CancelResult{}, err
		}
	}
	cancelled := make([]domain.ReviewRun, 0, len(running))
	for _, run := range running {
		current, ok, err := e.store.GetReviewRun(ctx, run.ID)
		if err != nil {
			return CancelResult{}, err
		}
		if ok && (current.Status == domain.ReviewRunCancelling || current.Status == domain.ReviewRunCancelled) {
			cancelled = append(cancelled, current)
		}
	}
	prs, err := e.prs.ListPRsBySession(ctx, workerID)
	if err != nil {
		return CancelResult{}, err
	}
	runs, err := e.store.ListReviewRunsBySession(ctx, workerID)
	if err != nil {
		return CancelResult{}, err
	}
	return CancelResult{ReviewerHandleID: primaryHandle, Reviews: PlanReviewers(prs, runs, multiHarnesses), CancelledRuns: cancelled}, nil
}

// cancelRun moves one in-flight run towards cancelled, once its reviewer (when
// it has one) was interrupted.
func (e *Engine) cancelRun(ctx stdctx.Context, run domain.ReviewRun, review domain.Review, hasReviewer bool, now time.Time) error {
	if run.Status == domain.ReviewRunQueued || !hasReviewer {
		// Nothing was started for this pass, so there is nothing to stop.
		_, err := e.transitionRun(ctx, run, []domain.ReviewRunStatus{run.Status}, domain.ReviewRunCancelled, domain.ReviewRunPatch{CancelledBy: domain.ReviewCancelledByUser, EndedAt: &now})
		return err
	}
	moved, err := e.transitionRun(ctx, run, []domain.ReviewRunStatus{domain.ReviewRunLaunching, domain.ReviewRunRunning}, domain.ReviewRunCancelling, domain.ReviewRunPatch{CancelledBy: domain.ReviewCancelledByUser, CancelRequestedAt: &now})
	if err != nil || !moved || !e.cancelConfirmed(ctx, review) {
		return err
	}
	_, err = e.transitionRun(ctx, run, []domain.ReviewRunStatus{domain.ReviewRunCancelling}, domain.ReviewRunCancelled, domain.ReviewRunPatch{EndedAt: &now})
	return err
}

// cancelConfirmed reports whether an interrupted reviewer has already
// stopped. A Chat interrupt settles its turn before returning; a terminal
// reviewer is stopped once its process is definitively gone.
func (e *Engine) cancelConfirmed(ctx stdctx.Context, review domain.Review) bool {
	if review.InterfaceMode == domain.ReviewerInterfaceChat {
		return true
	}
	alive, err := e.launcher.Alive(ctx, review.ReviewerHandleID, review.ReviewerLaunchID)
	return err == nil && !alive
}

// runningReviewersForCancel returns every reviewer row with a live handle that
// owns a running pass, selected reviewer first. Legacy runs with no harness
// resolve to the selected reviewer, matching currentReviewForCancel.
func (e *Engine) runningReviewersForCancel(ctx stdctx.Context, workerID domain.SessionID, selected domain.ReviewerHarness, running []domain.ReviewRun) ([]domain.Review, error) {
	var out []domain.Review
	seen := map[domain.ReviewerHarness]bool{}
	add := func(review domain.Review) {
		if review.ReviewerHandleID == "" || seen[review.Harness] {
			return
		}
		seen[review.Harness] = true
		out = append(out, review)
	}
	primary, ok, err := e.currentReviewForCancel(ctx, workerID, selected, running)
	if err != nil {
		return nil, err
	}
	if ok {
		add(primary)
	}
	for _, run := range running {
		if run.Harness == "" || seen[run.Harness] {
			continue
		}
		review, ok, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, run.Harness)
		if err != nil {
			return nil, err
		}
		if ok {
			add(review)
		}
	}
	return out, nil
}

func (e *Engine) currentReviewForCancel(ctx stdctx.Context, workerID domain.SessionID, selected domain.ReviewerHarness, running []domain.ReviewRun) (domain.Review, bool, error) {
	if len(running) > 0 {
		if selected != "" {
			for _, run := range running {
				if run.Harness != selected && run.Harness != "" {
					continue
				}
				review, ok, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, selected)
				if err != nil || (ok && review.ReviewerHandleID != "") {
					return review, ok, err
				}
				break
			}
		}
		for _, run := range running {
			if run.Harness == "" || run.Harness == selected {
				continue
			}
			review, ok, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, run.Harness)
			if err != nil || (ok && review.ReviewerHandleID != "") {
				return review, ok, err
			}
		}
	}
	return e.currentReviewForSession(ctx, workerID, selected)
}

func (e *Engine) currentReviewForSession(ctx stdctx.Context, workerID domain.SessionID, selected domain.ReviewerHarness) (domain.Review, bool, error) {
	if selected != "" {
		review, ok, err := e.store.GetReviewBySessionAndHarness(ctx, workerID, selected)
		if err != nil || ok {
			return review, ok, err
		}
	}
	return e.store.GetReviewBySession(ctx, workerID)
}

// TerminateReviewer destroys the live reviewer pane for a worker and cancels
// any active review runs. Unlike Cancel, this does not ask the reviewer
// adapter for a graceful interrupt sequence: worker termination/restore must
// remove the terminal pane itself. reason is logged; the runs record
// worker_lifecycle as who cancelled them.
func (e *Engine) TerminateReviewer(ctx stdctx.Context, workerID domain.SessionID, reason string) (TerminateResult, error) {
	return e.terminateReviewer(ctx, workerID, reason, false)
}

// ArchiveReviewer retires all reviewer surfaces but retains conversations and results.
func (e *Engine) ArchiveReviewer(ctx stdctx.Context, workerID domain.SessionID) error {
	_, err := e.terminateReviewer(ctx, workerID, "reviewer archived", true)
	return err
}

func (e *Engine) terminateReviewer(ctx stdctx.Context, workerID domain.SessionID, reason string, archive bool) (TerminateResult, error) {
	if workerID == "" {
		return TerminateResult{}, errors.Errorf("%w: worker session id is required", ErrInvalid)
	}
	if err := e.waitForChatRecovery(ctx); err != nil {
		return TerminateResult{}, err
	}
	unlock := e.lockWorker(workerID)
	defer unlock()
	reviews, err := e.store.ListReviewsBySession(ctx, workerID)
	if err != nil {
		return TerminateResult{}, err
	}
	active, err := e.store.ListActiveReviewRunsBySession(ctx, workerID)
	if err != nil {
		return TerminateResult{}, err
	}
	destroyedHandle := ""
	for _, review := range reviews {
		if archive && review.InterfaceMode == domain.ReviewerInterfaceChat {
			if err := e.stopReviewChatWork(ctx, review); err != nil {
				return TerminateResult{}, err
			}
		} else if review.ReviewerHandleID != "" {
			if err := e.launcher.Destroy(ctx, review.ReviewerHandleID); err != nil {
				return TerminateResult{}, err
			}
		}
		if destroyedHandle == "" {
			destroyedHandle = review.ReviewerHandleID
		}
	}
	if !archive && len(reviews) > 0 {
		if err := e.store.ClearReviewerHandle(ctx, workerID); err != nil {
			return TerminateResult{}, err
		}
	}
	by := domain.ReviewCancelledByWorkerLifecycle
	if archive {
		by = domain.ReviewCancelledByUser
	}
	if len(active) > 0 {
		slog.Default().InfoContext(ctx, "review runs cancelled with their reviewer", "session", workerID, "runs", len(active), "reason", reason)
	}
	// Destroy returned, so the stop is confirmed and the runs end cancelled.
	if err := e.endReviewerRuns(ctx, workerID, nil, endAsCancelled(by)); err != nil {
		return TerminateResult{}, err
	}
	if archive {
		if err := e.store.ArchiveReviewsBySession(ctx, workerID, e.clock()); err != nil {
			return TerminateResult{}, err
		}
		return TerminateResult{}, nil
	}
	cancelled := make([]domain.ReviewRun, 0, len(active))
	for _, run := range active {
		run.Status = domain.ReviewRunCancelled
		run.CancelledBy = by
		cancelled = append(cancelled, run)
	}
	return TerminateResult{ReviewerHandleID: destroyedHandle, CancelledRuns: cancelled}, nil
}

// reviewerSelection resolves which reviewer reviews the worker's PR: a
// persisted session preference wins, then the project's reviewer config, then
// the project's default worker config, then the worker's own harness when
// supported, otherwise claude-code.
func (e *Engine) reviewerSelection(
	ctx stdctx.Context,
	worker domain.SessionRecord,
) (domain.ReviewerHarness, domain.AgentConfig, error) {
	harness, config, err := e.savedReviewerSelection(ctx, worker)
	if err != nil {
		return "", domain.AgentConfig{}, err
	}
	_, started, err := e.store.GetReviewBySessionAndHarness(ctx, worker.ID, harness)
	return e.installedReviewer(ctx, harness, !started), config, err
}

func (e *Engine) installedReviewer(ctx stdctx.Context, harness domain.ReviewerHarness, saved bool) domain.ReviewerHarness {
	if e.installed == nil {
		return harness
	}
	return e.installed(ctx, harness, saved)
}

func (e *Engine) savedReviewerSelection(
	ctx stdctx.Context,
	worker domain.SessionRecord,
) (domain.ReviewerHarness, domain.AgentConfig, error) {
	if worker.ReviewerHarness != "" || !worker.ReviewerConfig.IsZero() {
		harness := worker.ReviewerHarness
		projectHarness, projectConfig, err := e.projectReviewerSelection(ctx, worker)
		if err != nil {
			return "", domain.AgentConfig{}, err
		}
		if harness == "" {
			harness = projectHarness
		}
		baseConfig := domain.AgentConfig{}
		if domain.SameAgent(domain.AgentHarness(harness), domain.AgentHarness(projectHarness)) {
			baseConfig = projectConfig
		}
		return harness, mergeReviewerAgentConfig(baseConfig, worker.ReviewerConfig), nil
	}
	return e.projectReviewerSelection(ctx, worker)
}

// kiroEffortProbe reports whether the installed Kiro CLI accepts
// `chat --effort` (see kiroagent.ProbeEffortFlag). Tests replace it.
var kiroEffortProbe = kiroagent.ProbeEffortFlag

func mergeReviewerAgentConfig(base, override domain.AgentConfig) domain.AgentConfig {
	if override.Model != "" {
		base.Model = override.Model
	}
	if override.Effort != "" {
		base.Effort = override.Effort
	}
	if override.Mode != "" {
		base.Mode = override.Mode
	}
	if override.Permissions != "" {
		base.Permissions = override.Permissions
	}
	return base
}

func (e *Engine) projectReviewerSelection(
	ctx stdctx.Context,
	worker domain.SessionRecord,
) (domain.ReviewerHarness, domain.AgentConfig, error) {
	selections, err := e.projectReviewerSelections(ctx, worker)
	if err != nil {
		return "", domain.AgentConfig{}, err
	}
	return selections[0].Harness, selections[0].AgentConfig, nil
}

// multiReviewerHarnesses returns the configured reviewer harnesses when the
// worker runs several reviewers side by side, or nil when a single reviewer
// applies (one configured, or a session-level reviewer preference).
func (e *Engine) multiReviewerHarnesses(ctx stdctx.Context, worker domain.SessionRecord) ([]domain.ReviewerHarness, error) {
	if worker.ReviewerHarness != "" || !worker.ReviewerConfig.IsZero() {
		return nil, nil
	}
	selections, err := e.projectReviewerSelections(ctx, worker)
	if err != nil || len(selections) < 2 {
		return nil, err
	}
	out := make([]domain.ReviewerHarness, 0, len(selections))
	for _, sel := range selections {
		out = append(out, sel.Harness)
	}
	return out, nil
}

// projectReviewerSelections returns every reviewer the project configures, in
// order, with duplicate harnesses collapsed to their first entry (a harness
// owns exactly one review row per session). With no configured reviewer it
// returns the single inherited default. The result is never empty.
func (e *Engine) projectReviewerSelections(
	ctx stdctx.Context,
	worker domain.SessionRecord,
) ([]domain.ReviewerConfig, error) {
	var cfg domain.ProjectConfig
	if e.projects != nil {
		if proj, ok, err := e.projects.GetProject(ctx, string(worker.ProjectID)); err != nil {
			return nil, err
		} else if ok {
			cfg = proj.Config
		}
	}
	if len(cfg.Reviewers) == 0 {
		if harness, config := cfg.DefaultWorkerReviewer(); harness != "" {
			return []domain.ReviewerConfig{{Harness: harness, AgentConfig: config}}, nil
		}
		return []domain.ReviewerConfig{{Harness: cfg.ResolveReviewerHarness(worker.Harness)}}, nil
	}
	seen := make(map[domain.ReviewerHarness]bool, len(cfg.Reviewers))
	out := make([]domain.ReviewerConfig, 0, len(cfg.Reviewers))
	for _, rv := range cfg.Reviewers {
		if seen[rv.Harness] {
			continue
		}
		seen[rv.Harness] = true
		out = append(out, domain.ReviewerConfig{Harness: rv.Harness, AgentConfig: rv.AgentConfig})
	}
	return out, nil
}

func (e *Engine) projectEnv(ctx stdctx.Context, id domain.ProjectID) (map[string]string, error) {
	if e.projects == nil {
		return nil, nil
	}
	project, ok, err := e.projects.GetProject(ctx, string(id))
	if err != nil || !ok {
		return nil, err
	}
	return project.Config.Env, nil
}

// reviewerRules reads the file from the default branch so a pull request cannot change the rules it is reviewed against.
func (e *Engine) reviewerRules(ctx stdctx.Context, id domain.ProjectID) (string, error) {
	if e.projects == nil {
		return "", nil
	}
	project, ok, err := e.projects.GetProject(ctx, string(id))
	if err != nil || !ok {
		return "", err
	}

	rules := strings.TrimSpace(project.Config.ReviewerRules)
	if len(rules) > domain.MaxProjectRulesBytes {
		return "", errors.Errorf("reviewerRules exceeds %d bytes", domain.MaxProjectRulesBytes)
	}
	path := strings.TrimSpace(project.Config.ReviewerRulesFile)
	if path == "" {
		return rules, nil
	}
	if e.ruleFiles == nil {
		return "", errors.Errorf("reviewerRulesFile %q: no rules file reader is configured", path)
	}
	body, err := e.ruleFiles.ReadDefaultBranchFile(ctx, project.Path, project.Config.WorktreeBaseBranch(), path, domain.MaxProjectRulesBytes)
	if err != nil {
		return "", errors.Errorf("reviewerRulesFile %q: read from the project default branch: %w", path, err)
	}
	trimmedBody := strings.TrimSpace(body)
	if len(trimmedBody) > domain.MaxProjectRulesBytes {
		return "", errors.Errorf("reviewerRulesFile %q exceeds %d bytes", path, domain.MaxProjectRulesBytes)
	}
	return strings.TrimSpace(rules + "\n\n" + trimmedBody), nil
}

func (e *Engine) upsertReview(ctx stdctx.Context, worker domain.SessionRecord, harness domain.ReviewerHarness, handleID, agentSessionID, reviewerLaunchID, checkoutRunID string, activityState domain.ActivityState, now time.Time) (domain.Review, error) {
	existing, ok, err := e.store.GetReviewBySessionAndHarness(ctx, worker.ID, harness)
	if err != nil {
		return domain.Review{}, err
	}
	agentSessionID = strings.TrimSpace(agentSessionID)
	review := domain.Review{
		ID:                     e.newID(),
		SessionID:              worker.ID,
		ProjectID:              worker.ProjectID,
		Harness:                harness,
		PRURL:                  "",
		ReviewerHandleID:       handleID,
		AgentSessionID:         agentSessionID,
		ReviewerLaunchID:       strings.TrimSpace(reviewerLaunchID),
		WorkspaceCheckoutRunID: checkoutRunID,
		ReviewerActivityState:  activityState,
		InterfaceMode:          domain.ReviewerInterfaceTUI,
		CreatedAt:              now,
		UpdatedAt:              now,
	}
	if ok {
		// Reuse the existing row's identity and creation time; UpsertReview
		// refreshes harness/pr_url/reviewer_handle_id/updated_at.
		review.ID = existing.ID
		review.IsArchived = existing.IsArchived
		if existing.IsArchived {
			review.ReviewerActivityState = existing.ReviewerActivityState
		}
		review.CreatedAt = existing.CreatedAt
		if checkoutRunID == "" {
			review.WorkspaceCheckoutRunID = existing.WorkspaceCheckoutRunID
		}
		if review.ReviewerLaunchID == "" {
			review.ReviewerLaunchID = existing.ReviewerLaunchID
		}
		if review.ReviewerActivityState == "" {
			review.ReviewerActivityState = existing.ReviewerActivityState
		}
		review.InterfaceMode = existing.InterfaceMode
		review.ProviderConversationID = existing.ProviderConversationID
		review.ControllerGeneration = existing.ControllerGeneration
		review.ControllerError = existing.ControllerError
	}
	if err := e.store.UpsertReview(ctx, review); err != nil {
		return domain.Review{}, err
	}
	return review, nil
}

func (e *Engine) setReviewerInterfaceMode(ctx stdctx.Context, reviewID string, mode domain.ReviewerInterfaceMode, now time.Time) error {
	ok, err := e.store.SetReviewInterfaceMode(ctx, reviewID, mode, now)
	if err != nil {
		return err
	}
	if !ok {
		return errors.Errorf("%w: reviewer %q", ErrNotFound, reviewID)
	}
	return nil
}

// stopReviewChatWork settles durable work even when no controller survived a
// daemon restart. It runs before replacing the review controller fence.
func (e *Engine) stopReviewChatWork(ctx stdctx.Context, review domain.Review) error {
	if review.InterfaceMode != domain.ReviewerInterfaceChat {
		return nil
	}
	if err := e.launcher.Destroy(ctx, reviewerChatHandlePrefix+review.ID); err != nil {
		return errors.Errorf("stop previous reviewer Chat: %w", err)
	}
	return e.store.SettleReviewChatWork(ctx, review.ID, e.clock())
}

// beginHarnessUse holds the harness against updates until the caller records
// the reviewer it launches.
func (e *Engine) beginHarnessUse(harness domain.ReviewerHarness) (func(), error) {
	if e.harnessUse == nil {
		return func() {}, nil
	}
	release, ok := e.harnessUse.TryBeginHarnessUse(domain.AgentHarness(harness))
	if !ok {
		return nil, errors.Errorf("%w: %s", ErrHarnessInstallActive, harness)
	}
	return release, nil
}
