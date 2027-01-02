package sessionmanager

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type asyncChatSpawn struct {
	cfg               ports.SpawnConfig
	project           domain.ProjectRecord
	projectKind       domain.ProjectKind
	record            domain.SessionRecord
	branch            string
	prompt            string
	systemPrompt      string
	systemPromptFile  string
	promptBytes       int
	systemPromptBytes int
	preparation       *taskPreparation
	// earlyAgent means the preparation's agent is already running with this
	// spawn's settings.
	earlyAgent     bool
	releaseHarness func()
	retry          bool
	// attribution is the trailer decision made before the first prompt,
	// applied by the workspace setup in the background.
	attribution spawnAttribution
}

type asyncChatSpawnRun struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// beginAsyncChatSpawn publishes the session, records the opening prompt in the
// durable queue, and hands the rest to the background.
func (m *Manager) beginAsyncChatSpawn(ctx context.Context, in asyncChatSpawn) (domain.SessionRecord, int, int, error) {
	id := in.record.ID
	rollback := func() {
		if in.retry {
			return // the session and its existing queue already belong to the user
		}
		if in.preparation == nil {
			m.rollbackSpawnSeedRowAfterFailure(ctx, id)
			return
		}
		cleanupCtx, cancel := spawnRollbackContext(ctx)
		m.discardClaimedTaskPreparation(cleanupCtx, in.preparation)
		cancel()
	}
	rec := in.record
	var err error
	if rec.ProvisionState != domain.SessionProvisionProvisioning || rec.ProvisionError != "" {
		rec, err = m.setProvisionState(ctx, id, domain.SessionProvisionProvisioning, "")
		if err != nil {
			rollback()
			return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnCreate, err)
		}
	} else if m.provisionObserver != nil {
		m.provisionObserver(ctx, rec, domain.SessionProvisionProvisioning, nil)
	}
	if !in.retry && len(in.cfg.Attachments) > 0 {
		stageStarted := time.Now()
		for i, attachment := range in.cfg.Attachments {
			if err := m.attachments.PutCanonicalSource(ctx, id, spawnAttachmentName(i, attachment), attachmentSource(attachment)); err != nil {
				rollback()
				return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnAttachments, err)
			}
		}
		m.logAsyncChatSpawnStage(id, "spawn_attachments", stageStarted)
	}
	if in.earlyAgent {
		// The running agent takes the queued prompt at once, so record the prompt
		// and copy the attachments into the worktree before queueing it.
		var updateErr, attachErr error
		if rec.Metadata.Prompt != in.prompt {
			rec.Metadata.Prompt = in.prompt
			updateErr = m.store.UpdateSession(ctx, rec)
		}
		if len(in.cfg.Attachments) > 0 {
			attachErr = m.restoreAttachments(ctx, id, in.preparation.workspace)
		} else if hasCanonical, err := m.attachments.HasCanonical(id); err != nil {
			attachErr = err
		} else if hasCanonical {
			attachErr = m.restoreAttachments(ctx, id, in.preparation.workspace)
		}
		if err := errors.Join(updateErr, attachErr); err != nil {
			rollback()
			return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnAttachments, err)
		}
	}
	if in.prompt != "" {
		if _, err := m.chat.QueueChatPrompt(ctx, id, in.prompt, queuedOpeningPromptSender(in.cfg)); err != nil {
			rollback()
			return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnDeliverPrompt, err)
		}
		rec, err = m.getRecord(ctx, id)
		if err != nil {
			rollback()
			return domain.SessionRecord{}, 0, 0, err
		}
	}
	in.record = rec
	// Each Setup step has its own limit; the start budget leaves room for all of them.
	bg, cancel := context.WithTimeout(m.backgroundContext, postCreateBudget(asyncChatSpawnBudget, m.setupSteps(ctx, in.project)))
	// The outcome event reads this start's steps from the request's trace.
	bg = carrySpawnTrace(ctx, bg)
	NoteSpawnLaunch(ctx, domain.SessionModeChat, true)
	run := &asyncChatSpawnRun{cancel: cancel, done: make(chan struct{})}
	m.asyncChatSpawnsMu.Lock()
	m.asyncChatSpawns[id] = run
	m.asyncChatSpawnsMu.Unlock()
	var releaseSpace func()
	if retain := in.cfg.RetainAttachmentSpace; retain != nil {
		releaseSpace = retain()
	}
	m.runInBackground(func() {
		if releaseSpace != nil {
			defer releaseSpace()
		}
		if in.retry {
			defer m.endAgentResume(id)
		}
		defer func() {
			if in.releaseHarness != nil {
				in.releaseHarness()
			}
			cancel()
			m.asyncChatSpawnsMu.Lock()
			if m.asyncChatSpawns[id] == run {
				delete(m.asyncChatSpawns, id)
			}
			close(run.done)
			m.asyncChatSpawnsMu.Unlock()
		}()
		m.completeAsyncChatSpawn(bg, in)
	})
	return rec, in.promptBytes, in.systemPromptBytes, nil
}

// asyncChatSpawnBudget bounds a background start so a hung provider leaves a
// failed session the user can act on rather than a permanent "starting". The
// project's Setup steps get their own time on top (postCreateBudget: each
// step's time limit, domain.DefaultScriptStepTimeoutMinutes unless it sets
// one), so a long Setup step is never cut short.
const asyncChatSpawnBudget = 10 * time.Minute

// completeAsyncChatSpawn keeps the visible session and queue on failure.
func (m *Manager) completeAsyncChatSpawn(ctx context.Context, in asyncChatSpawn) {
	id := in.record.ID
	totalStarted := time.Now()
	// The naming call is its own provider process. It starts once this
	// session's provider is up and has its prompt, so it does not compete with
	// that start for CPU; the branch is kept private from here until it settles.
	var taskName func() generatedTaskName
	cancelNaming := context.CancelFunc(func() {})
	if taskNamingApplies(in.cfg) {
		if !in.record.BranchNaming && m.setBranchNaming(id, true) {
			in.record.BranchNaming = true
		}
		// Until naming starts, a failed start settles the flag itself.
		cancelNaming = func() { m.setBranchNaming(id, false) }
	}
	namingHandedOff := false
	defer func() {
		if !namingHandedOff {
			cancelNaming()
		}
	}()
	stageStarted := totalStarted
	var ws ports.WorkspaceInfo
	var workspaceProject *ports.WorkspaceProjectInfo
	var err error
	reusePublishedWorkspace := in.retry && in.record.Metadata.WorkspacePath != ""
	if reusePublishedWorkspace {
		if missing, _ := workspacePathMissing(in.record.Metadata.WorkspacePath); missing {
			// A saved worktree that no longer exists (removed by hand, or left
			// mid-move by an older build) is created again, with every step shown.
			reusePublishedWorkspace, in.record.ProvisionSteps = false, nil
		}
	}
	plan := provisionPlan(in, reusePublishedWorkspace)
	deferProgress := in.earlyAgent && in.preparation != nil && in.record.Metadata.WorkspacePath != "" &&
		!slices.Contains(plan, domain.SessionProvisionStepSetup)
	progress := m.startProvisionProgress(ctx, id, plan, deferProgress)
	fail := func(cause error) {
		if progress.deferred {
			cleanupCtx, cancel := spawnRollbackContext(ctx)
			progress.publish(cleanupCtx)
			cancel()
		}
		m.failAsyncChatSpawn(ctx, id, in.record.Kind, cause)
		m.saveRequestedBranch(ctx, id, in.cfg)
	}
	if reusePublishedWorkspace {
		ws, err = m.workspaceFor(ctx, in.record)
		if err != nil {
			fail(wrapSpawnStage(id, ErrWorkspaceCreate, err))
			if in.preparation != nil {
				in.preparation.cancel()
				<-in.preparation.done
				if in.preparation.workspace.Path != "" {
					m.cleanupAsyncChatWorkspace(ctx, id, in.preparation.workspace, in.preparation.workspaceProject)
				}
			}
			return
		}
		if in.projectKind == domain.ProjectKindWorkspace {
			var rows []ports.WorkspaceRepoInfo
			rows, _, err = m.workspaceProjectRows(ctx, in.record)
			if err == nil {
				workspaceProject = &ports.WorkspaceProjectInfo{Root: ws, Worktrees: rows}
			}
		}
	}
	if in.preparation != nil {
		prepared := BeginSpawnStep(ctx, SpawnStepWorktree)
		ws, workspaceProject, err = m.awaitTaskPreparation(ctx, in.preparation)
		if err != nil && ctx.Err() != nil {
			prepared(err)
			in.preparation.cancel()
			fail(wrapSpawnStage(id, ErrWorkspaceCreate, err))
			// The claimed preparation has no timer or cache entry. Keep owning its
			// cleanup after the visible session fails, even if Create returns late.
			<-in.preparation.done
			if in.preparation.workspace.Path != "" {
				m.cleanupAsyncChatWorkspace(ctx, id, in.preparation.workspace, in.preparation.workspaceProject)
			}
			return
		}
		// A preparation that failed on its own falls back to a fresh worktree
		// below; only that attempt's outcome is the spawn's.
		prepared(nil)
	}
	// The foreground response must not wait behind Git, but the background
	// workspace lifecycle still serializes with spawn, restore and cleanup.
	releaseWorkspaceGate := sync.OnceFunc(m.acquireWorkspaceGate(in.cfg.ProjectID))
	ctx = context.WithValue(ctx, spawnWorkspaceGateKey{}, releaseWorkspaceGate)
	defer releaseWorkspaceGate()
	if ws.Path == "" {
		fetched := BeginSpawnStep(ctx, SpawnStepBranchFetch)
		baseRefs := m.refreshDefaultBranchesBestEffort(ctx, in.project, strings.TrimSpace(in.cfg.BaseBranch) != "")
		m.saveRequestedBranch(ctx, id, in.cfg)
		err = m.fetchRequestedBranch(ctx, in.project, in.cfg)
		fetched(err)
		if err == nil {
			m.logAsyncChatSpawnStage(id, "default_branch_refresh", stageStarted)
			progress.complete(ctx, domain.SessionProvisionStepFetch)
			stageStarted = time.Now()
			created := BeginSpawnStep(ctx, SpawnStepWorktree)
			ws, workspaceProject, err = m.createSessionWorkspace(ctx, in.project, in.cfg, id, in.branch, baseRefs)
			created(err)
		}
	} else {
		m.logAsyncChatSpawnStage(id, "prepared_workspace_wait", stageStarted)
		stageStarted = time.Now()
	}
	if err != nil {
		if ws.Path != "" {
			m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
		}
		fail(wrapSpawnStage(id, ErrWorkspaceCreate, err))
		return
	}
	if err := ctx.Err(); err != nil {
		m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
		fail(err)
		return
	}
	m.logAsyncChatSpawnStage(id, "workspace_create", stageStarted)
	progress.complete(ctx, domain.SessionProvisionStepWorktree)
	stageStarted = time.Now()
	if !reusePublishedWorkspace || slices.Contains(plan, domain.SessionProvisionStepSetup) {
		provisioned := BeginSpawnStep(ctx, SpawnStepSetup)
		err := m.provisionSpawnWorkspace(ctx, in.project, id, ws.Path, in.attribution)
		provisioned(err)
		if err != nil {
			m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
			fail(wrapSpawnStage(id, ErrWorkspaceProvision, err))
			return
		}
	} else {
		// A reused workspace skips Setup but still credits Orchestrator.
		if in.attribution.decided {
			m.configureAttribution(ctx, in.project, ws.Path, in.attribution.coAuthor)
		} else {
			m.applyCommitAttribution(ctx, in.project, id, ws.Path, attributionFromSettings)
		}
	}
	if err := ctx.Err(); err != nil {
		m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
		fail(err)
		return
	}
	m.logAsyncChatSpawnStage(id, "workspace_provision", stageStarted)
	progress.complete(ctx, domain.SessionProvisionStepSetup)
	// Publish the worktree now rather than at the controller commit. Until the
	// row carries it, every workspace-scoped read answers
	// SESSION_WORKSPACE_NOT_FOUND, and the provider start that follows is long
	// enough for the desktop's bounded readiness poll to give up on a session
	// that is perfectly fine. It also means an interrupted start leaves a row
	// that knows which worktree to clean up.
	stageStarted = time.Now()
	workspaceAlreadyPublished := in.preparation != nil && ws.Path != "" &&
		ws.Path == in.record.Metadata.WorkspacePath &&
		ws.Branch == in.record.Metadata.Branch &&
		ws.RepoPath == in.record.Metadata.WorkspaceRepoPath
	if !workspaceAlreadyPublished {
		updated, err := m.store.SetSessionProvisionedWorkspace(
			ctx, id, ws.Branch, ws.Path, ws.RepoPath, m.clock())
		if err != nil {
			m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
			fail(err)
			return
		}
		if !updated || ctx.Err() != nil {
			m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
			if err := ctx.Err(); err != nil {
				fail(err)
			}
			return
		}
		m.logAsyncChatSpawnStage(id, "workspace_publish", stageStarted)
	} else if err := ctx.Err(); err != nil {
		m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
		fail(err)
		return
	}
	// A concurrent StageAttachments call must either see this workspace path and
	// write directly into it, or land in canonical storage before this replay.
	// This also projects opening attachments saved before the early response.
	stageStarted = time.Now()
	hasAttachments := len(in.cfg.Attachments) > 0
	if !hasAttachments {
		var hasCanonical bool
		hasCanonical, err = m.attachments.HasCanonical(id)
		if err != nil {
			fail(wrapSpawnStage(id, ErrSpawnAttachments, err))
			return
		}
		hasAttachments = hasCanonical
	}
	if hasAttachments {
		if err := m.restoreAttachments(ctx, id, ws); err != nil {
			fail(wrapSpawnStage(id, ErrSpawnAttachments, err))
			return
		}
	}
	m.logAsyncChatSpawnStage(id, "attachment_restore", stageStarted)

	record, err := m.getRecord(ctx, id)
	if err != nil {
		m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
		fail(err)
		return
	}
	if err := ctx.Err(); err != nil {
		m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
		fail(err)
		return
	}
	if workspaceAlreadyPublished && (record.IsTerminated || !record.ProvisionState.IsProvisioning()) {
		m.cleanupAsyncChatWorkspace(ctx, id, ws, workspaceProject)
		return
	}
	stageStarted = time.Now()
	started := BeginSpawnStep(ctx, SpawnStepAgentStart)
	if in.earlyAgent && m.chat.HasLiveChatController(id) {
		m.logger.Debug("spawn: using the prepared task's agent", "sessionID", id)
	} else if _, err := m.launchChatController(ctx, chatSpawn{
		cfg:              in.cfg,
		project:          in.project,
		projectKind:      in.projectKind,
		record:           record,
		workspace:        ws,
		workspaceProject: workspaceProject,
		prompt:           in.prompt,
		systemPrompt:     in.systemPrompt,
		systemPromptFile: in.systemPromptFile,
		// The opening prompt is already a queued turn; the drain below delivers
		// it together with anything typed while this was starting.
		promptQueued: true,
	}); err != nil {
		started(err)
		fail(err)
		return
	}
	started(nil)
	// The agent owns the checkout now; nothing below touches the workspace.
	releaseWorkspaceGate()
	m.logAsyncChatSpawnStage(id, "controller_start", stageStarted)
	stageStarted = time.Now()
	if err := m.chat.DrainChatQueue(ctx, id); err != nil {
		fail(wrapSpawnStage(id, ErrSpawnDeliverPrompt, err))
		return
	}
	m.logAsyncChatSpawnStage(id, "queue_drain", stageStarted)
	taskName, cancelNaming = m.startTaskNaming(in.cfg, in.record, in.project.Config)
	stageStarted = time.Now()
	if _, err := m.setProvisionState(ctx, id, domain.SessionProvisionReady, ""); err != nil {
		fail(err)
		return
	}
	m.logAsyncChatSpawnStage(id, "mark_ready", stageStarted)
	progress.complete(ctx, domain.SessionProvisionStepAgent)
	// Only a start that succeeded gets a generated branch name.
	namingHandedOff = true
	m.nameTaskBranchLater(ctx, record, ws, workspaceProject, taskName, cancelNaming)
	m.logAsyncChatSpawnStage(id, "total", totalStarted)
}

// provisionProgress publishes a start's checklist. Finishing one stage and
// starting the next is a single write, so the checklist never shows a gap
// between them. Updates are best effort; a missed completion can replay a stage
// on retry.
type provisionProgress struct {
	m        *Manager
	id       domain.SessionID
	steps    []domain.SessionProvisionStep
	deferred bool
}

// startProvisionProgress plans the stages this start will run and marks the
// first one running. A failed start leaves its stage running; readers treat a
// running stage on a failed session as the stage that failed.
func (m *Manager) startProvisionProgress(ctx context.Context, id domain.SessionID, plan []domain.SessionProvisionStepID, deferred bool) *provisionProgress {
	p := &provisionProgress{m: m, id: id, steps: make([]domain.SessionProvisionStep, len(plan)), deferred: deferred}
	for i, step := range plan {
		p.steps[i] = domain.SessionProvisionStep{ID: step, Status: domain.SessionProvisionStepPending}
	}
	p.startNext()
	if !p.deferred {
		p.publish(ctx)
	}
	return p
}

// complete finishes stage id, if it is the one running, and starts the next
// pending stage. It is a no-op for a stage that is not running.
func (p *provisionProgress) complete(ctx context.Context, id domain.SessionProvisionStepID) {
	i := slices.IndexFunc(p.steps, func(step domain.SessionProvisionStep) bool {
		return step.ID == id && step.Status == domain.SessionProvisionStepRunning
	})
	if i < 0 {
		return
	}
	now := p.m.clock()
	p.steps[i].Status, p.steps[i].EndedAt = domain.SessionProvisionStepDone, &now
	p.startNext()
	if !p.deferred || p.allDone() {
		p.publish(ctx)
	}
}

func (p *provisionProgress) allDone() bool {
	for _, step := range p.steps {
		if step.Status != domain.SessionProvisionStepDone {
			return false
		}
	}
	return len(p.steps) > 0
}

func (p *provisionProgress) startNext() {
	i := slices.IndexFunc(p.steps, func(step domain.SessionProvisionStep) bool {
		return step.Status == domain.SessionProvisionStepPending
	})
	if i < 0 {
		return
	}
	now := p.m.clock()
	p.steps[i].Status, p.steps[i].StartedAt = domain.SessionProvisionStepRunning, &now
}

func (p *provisionProgress) publish(ctx context.Context) {
	if err := p.m.store.SetSessionProvisionSteps(ctx, p.id, p.steps, p.m.clock()); err != nil {
		p.m.logger.Warn("spawn: publish start-up progress", "sessionID", p.id, "error", err)
	}
}

// provisionPlan lists the stages completeAsyncChatSpawn will run, in order.
func provisionPlan(in asyncChatSpawn, reusePublishedWorkspace bool) []domain.SessionProvisionStepID {
	var plan []domain.SessionProvisionStepID
	if !reusePublishedWorkspace && (!in.retry || len(in.record.ProvisionSteps) == 0) {
		if in.preparation == nil {
			plan = append(plan, domain.SessionProvisionStepFetch)
		}
		plan = append(plan, domain.SessionProvisionStepWorktree)
		if slices.ContainsFunc(in.project.Config.PostCreate, func(command string) bool {
			return strings.TrimSpace(command) != ""
		}) {
			plan = append(plan, domain.SessionProvisionStepSetup)
		}
	}
	if in.retry && len(in.record.ProvisionSteps) > 0 {
		for _, step := range in.record.ProvisionSteps {
			if step.ID != domain.SessionProvisionStepAgent && step.Status != domain.SessionProvisionStepDone {
				plan = append(plan, step.ID)
			}
		}
	}
	return append(plan, domain.SessionProvisionStepAgent)
}

func (m *Manager) logAsyncChatSpawnStage(id domain.SessionID, stage string, started time.Time) {
	m.logger.Info("spawn: asynchronous chat stage",
		"sessionID", id,
		"stage", stage,
		"duration", time.Since(started),
	)
}

// saveRequestedBranch keeps the branch the caller named on a session without a
// worktree, so a retry looks up and checks out the same one.
func (m *Manager) saveRequestedBranch(ctx context.Context, id domain.SessionID, cfg ports.SpawnConfig) {
	if cfg.Branch == "" || cfg.RequireNewBranch {
		return
	}
	saveCtx, cancel := spawnRollbackContext(ctx)
	defer cancel()
	rec, ok, err := m.store.GetSession(saveCtx, id)
	if err == nil && (!ok || rec.Metadata.WorkspacePath != "" || rec.Metadata.Branch == cfg.Branch) {
		return
	}
	if err == nil {
		_, err = m.store.SetSessionProvisionedWorkspace(saveCtx, id, cfg.Branch, "", "", m.clock())
	}
	if err != nil {
		m.logger.Warn("spawn: save requested branch", "sessionID", id, "branch", cfg.Branch, "error", err)
	}
}

// savedRequestedBranch returns the branch the caller named, or "" when the
// session's saved branch was generated.
func savedRequestedBranch(rec domain.SessionRecord, generated string) string {
	saved := rec.Metadata.Branch
	if rec.Metadata.WorkspacePath == "" {
		// Besides saveRequestedBranch, only a task preparation saves a branch
		// before its worktree, and its start has no fetch step.
		fetchStep := slices.ContainsFunc(rec.ProvisionSteps, func(step domain.SessionProvisionStep) bool {
			return step.ID == domain.SessionProvisionStepFetch
		})
		if rec.Kind == domain.KindWorker && saved == generated && !fetchStep {
			return ""
		}
		return saved
	}
	// A generated branch can carry a suffix or have been renamed after its task.
	if rec.TemporaryBranch != "" || strings.HasPrefix(saved, generated) {
		return ""
	}
	return saved
}

// failAsyncChatSpawn preserves the visible row and queue for retry.
func (m *Manager) failAsyncChatSpawn(ctx context.Context, id domain.SessionID, kind domain.SessionKind, cause error) {
	// ctx is the start's own budget: a stage it killed is a timeout.
	cause = classifySpawnError(ctx, RelabelSpawnTimeout(cause, ctx))
	m.logger.Error("spawn: asynchronous chat start failed", "sessionID", id, "error", cause)
	// The 201 has already gone out, so the request logger never sees this.
	// The harness id is only a diagnostic tag. Its read gets its own short
	// deadline, taken from the caller rather than the rollback context, so a
	// blocked store cannot spend the budget that the
	// stop and failure-state writes below need.
	var agent domain.AgentHarness
	lookupCtx, cancelLookup := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	if rec, ok, err := m.store.GetSession(lookupCtx, id); err == nil && ok {
		agent = rec.Harness
	}
	cancelLookup()
	// Started after the lookup so recovery keeps its full rollback budget.
	cleanupCtx, cancel := spawnRollbackContext(ctx)
	defer cancel()
	captureBackgroundFaultFor(cleanupCtx, cause, "chat_spawn", "", agent)
	m.stopChatBestEffort(cleanupCtx, id)
	if _, err := m.setProvisionStateCause(cleanupCtx, id, domain.SessionProvisionFailed, startFailureMessage(kind, cause), cause); err != nil {
		m.logger.Error("spawn: record failed start", "sessionID", id, "error", err)
		captureBackgroundFault(cleanupCtx, err, "chat_spawn", "record_failure")
	}
}

// These do not offer to move the session: a failed start removes its unused
// worktree, and an account move needs one.
const (
	usageLimitedStart        = "The agent's account reached its usage limit, so this session could not start. "
	usageLimitedStartMessage = usageLimitedStart +
		"Any message you sent is saved. Retry after the limit resets, or start a new session with another model, account or agent."
	usageLimitedStartNoRetryMessage = usageLimitedStart +
		"Start a new one after the limit resets, or use another model, account or agent."
	usageLimitedResumedStartMessage = usageLimitedStart +
		"Retry after the limit resets, or start a new session with another model, account or agent. " +
		"If your message shows as failed, send it again once the session starts."
)

func canRetryFailedStart(kind domain.SessionKind) bool {
	return kind == domain.KindWorker || kind == domain.KindOrchestrator
}

// startFailureMessage explains a failed start in the user's terms.
func startFailureMessage(kind domain.SessionKind, cause error) string {
	var setupErr *SetupStepError
	if errors.As(cause, &setupErr) {
		return setupErr.Error()
	}
	if guidance, _, _, ok := ProjectNotARepoGuidance(cause); ok {
		return guidance
	}
	if errors.Is(cause, ports.ErrChatUsageLimited) {
		if !canRetryFailedStart(kind) {
			return usageLimitedStartNoRetryMessage
		}
		return usageLimitedStartMessage
	}
	return cause.Error()
}

// resumedStartFailureMessage promises no delivery: a failed first dispatch has
// already settled the opening message, and a retry must not send it twice.
func resumedStartFailureMessage(cause error) string {
	if errors.Is(cause, ports.ErrChatUsageLimited) {
		return usageLimitedResumedStartMessage
	}
	return cause.Error()
}

// retryFailedChatSpawn reuses the published session and durable turn queue.
// Queueing the opening brief again would send the user's task twice.
func (m *Manager) retryFailedChatSpawn(ctx context.Context, rec domain.SessionRecord, releaseHarness func()) (RestoreResult, bool, error) {
	if !canRetryFailedStart(rec.Kind) || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat || m.chat == nil {
		return RestoreResult{}, false, errors.Errorf("retry start %s: %w", rec.ID, ports.ErrChatUnsupported)
	}
	if m.chat.HasLiveChatController(rec.ID) {
		if _, err := m.setProvisionState(ctx, rec.ID, domain.SessionProvisionProvisioning, ""); err != nil {
			return RestoreResult{}, false, err
		}
		progress := m.startProvisionProgress(ctx, rec.ID, []domain.SessionProvisionStepID{domain.SessionProvisionStepAgent}, false)
		if err := m.chat.DrainChatQueue(ctx, rec.ID); err != nil {
			cleanupCtx, cancel := spawnRollbackContext(ctx)
			defer cancel()
			if _, writeErr := m.setProvisionStateCause(cleanupCtx, rec.ID, domain.SessionProvisionFailed, resumedStartFailureMessage(err), err); writeErr != nil {
				return RestoreResult{}, false, errors.Join(err, writeErr)
			}
			return RestoreResult{}, false, err
		}
		if _, err := m.setProvisionState(ctx, rec.ID, domain.SessionProvisionReady, ""); err != nil {
			cleanupCtx, cancel := spawnRollbackContext(ctx)
			defer cancel()
			if _, writeErr := m.setProvisionStateCause(cleanupCtx, rec.ID, domain.SessionProvisionFailed, resumedStartFailureMessage(err), err); writeErr != nil {
				return RestoreResult{}, false, errors.Join(err, writeErr)
			}
			return RestoreResult{}, false, err
		}
		progress.complete(ctx, domain.SessionProvisionStepAgent)
		ready, err := m.getRecord(ctx, rec.ID)
		return RestoreResult{Session: ready, Mode: RestoreModeNative}, false, err
	}
	if rec.Metadata.ProviderConversationID != "" {
		var err error
		rec, err = m.setProvisionState(ctx, rec.ID, domain.SessionProvisionProvisioning, "")
		if err != nil {
			return RestoreResult{}, false, err
		}
		progress := m.startProvisionProgress(ctx, rec.ID, []domain.SessionProvisionStepID{domain.SessionProvisionStepAgent}, false)
		fail := func(cause error) (RestoreResult, bool, error) {
			cleanupCtx, cancel := spawnRollbackContext(ctx)
			defer cancel()
			if _, err := m.setProvisionStateCause(cleanupCtx, rec.ID, domain.SessionProvisionFailed, resumedStartFailureMessage(cause), cause); err != nil {
				return RestoreResult{}, false, errors.Join(cause, err)
			}
			return RestoreResult{}, false, cause
		}
		resumed, err := m.resumeAgentRecordWithPolicy(ctx, "retry start", rec, false)
		if err != nil {
			return fail(err)
		}
		if err := m.chat.DrainChatQueue(ctx, rec.ID); err != nil {
			return fail(err)
		}
		resumed.Session, err = m.setProvisionState(ctx, rec.ID, domain.SessionProvisionReady, "")
		if err != nil {
			return fail(err)
		}
		progress.complete(ctx, domain.SessionProvisionStepAgent)
		resumed.Session, err = m.getRecord(ctx, rec.ID)
		if err != nil {
			return RestoreResult{}, false, err
		}
		return resumed, false, nil
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return RestoreResult{}, false, err
	}
	// A retry decides attribution again, before its prompt is written, and
	// carries the decision to its workspace setup.
	attribution := spawnAttribution{coAuthor: m.recordSpawnAttributionFor(ctx, project, rec.ID), decided: true}
	systemPrompt, err := m.buildSystemPrompt(withPromptHarness(ctx, rec.Harness), rec.Kind, rec.ProjectID, rec.ID, rec.RequestedOutput, true)
	if err != nil {
		return RestoreResult{}, false, err
	}
	// The retry reuses the original session id, so this rewrites the same
	// prompt file the SessionStart hook reads; without it a retried chat
	// session would start with hooks but no standing instructions.
	systemPromptFile, err := m.prepareSystemPromptFile(rec.ID, rec.Harness, systemPrompt)
	if err != nil {
		return RestoreResult{}, false, wrapSpawnStage(rec.ID, ErrSpawnSystemPrompt, err)
	}
	config := restoredAgentConfig(rec, project.Config)
	cfg := ports.SpawnConfig{
		ProjectID: rec.ProjectID, IssueID: rec.IssueID, Kind: rec.Kind,
		Harness: rec.Harness, RequestedMode: domain.SessionModeChat,
		AgentConfig: config, AgentConfigResolved: true, Async: true,
	}
	if m.forkRetry != nil && m.isSessionFork(ctx, rec.ID) {
		// A fork that failed to start is copied again from its original;
		// a plain restart would leave an empty chat in a blank worktree.
		fork, err := m.forkRetry(ctx, rec)
		if err != nil {
			return RestoreResult{}, false, errors.Errorf("retry fork %s: %w", rec.ID, err)
		}
		cfg.Fork = fork
	}
	if rec.Harness == domain.HarnessCodex {
		// ChatUI can change the saved model independently of effort, and provider
		// capabilities can change between attempts. Validate the actual pair
		// without merging today's project defaults back into the saved choices.
		cfg.EffortOverride = true
		resolved, err := m.resolveAgentConfig(ctx, cfg, domain.ProjectConfig{})
		if errors.Is(err, ports.ErrUnsupportedEffort) {
			cfg.AgentConfig.Effort = "" // use this model's provider default
			resolved, err = m.resolveAgentConfig(ctx, cfg, domain.ProjectConfig{})
		}
		if err != nil {
			return RestoreResult{}, false, err
		}
		cfg.AgentConfig = resolved
	}
	projectKind := projectKindForSession(project, rec.ProjectID)
	generated := DefaultSpawnBranch(rec.ID, rec.Kind, sessionPrefix(project), projectKind, m.dataDir)
	branch := cmp.Or(rec.Metadata.Branch, generated)
	cfg.Branch = savedRequestedBranch(rec, generated)
	retried, _, _, err := m.beginAsyncChatSpawn(ctx, asyncChatSpawn{
		cfg: cfg, project: project, projectKind: projectKind,
		record: rec, branch: branch, systemPrompt: systemPrompt, systemPromptFile: systemPromptFile,
		retry: true, releaseHarness: releaseHarness,
		attribution: attribution,
	})
	if err != nil {
		return RestoreResult{}, false, err
	}
	return RestoreResult{Session: retried, Mode: RestoreModeSavedPrompt}, true, nil
}

func (m *Manager) cleanupAsyncChatWorkspace(ctx context.Context, id domain.SessionID, ws ports.WorkspaceInfo, workspaceProject *ports.WorkspaceProjectInfo) {
	cleanupCtx, cancel := spawnRollbackContext(ctx)
	defer cancel()
	if m.chat != nil && m.chat.HasLiveChatController(id) {
		m.stopChatBestEffort(cleanupCtx, id) // a prepared task's agent is already running here
	}
	destroyed := m.destroySpawnWorkspace(cleanupCtx, ws, workspaceProject)
	// The untimed cleanup script may have outlived the original write budget.
	cancel()
	cleanupCtx, cancel = spawnRollbackContext(ctx)
	defer cancel()
	if destroyed {
		m.clearProvisionedWorkspace(cleanupCtx, id, ws.Path)
	} else {
		updated, err := m.store.SetSessionProvisionedWorkspace(
			cleanupCtx, id, ws.Branch, ws.Path, ws.RepoPath, m.clock())
		if err != nil || !updated {
			m.logger.Warn("spawn: preserve failed workspace", "sessionID", id, "workspacePath", ws.Path, "updated", updated, "error", err)
		}
	}
}

func (m *Manager) setProvisionState(
	ctx context.Context,
	id domain.SessionID,
	state domain.SessionProvisionState,
	message string,
) (domain.SessionRecord, error) {
	return m.setProvisionStateCause(ctx, id, state, message, nil)
}

// ProvisionObserver hears every durable provision-state write of an
// asynchronous start: provisioning opens an attempt, ready or failed settles
// it. cause is the failure when the writer had one. It runs on the writer's
// goroutine, so it must not block.
type ProvisionObserver func(ctx context.Context, rec domain.SessionRecord, state domain.SessionProvisionState, cause error)

// SetProvisionObserver installs the observer. Call it during wiring, before
// any spawn runs.
func (m *Manager) SetProvisionObserver(fn ProvisionObserver) { m.provisionObserver = fn }

func (m *Manager) setProvisionStateCause(
	ctx context.Context,
	id domain.SessionID,
	state domain.SessionProvisionState,
	message string,
	cause error,
) (domain.SessionRecord, error) {
	if _, err := m.store.SetSessionProvisionState(ctx, id, state, message, m.clock()); err != nil {
		return domain.SessionRecord{}, err
	}
	rec, err := m.getRecord(ctx, id)
	if err == nil && m.provisionObserver != nil {
		if cause == nil && state == domain.SessionProvisionFailed {
			cause = errors.New("asynchronous start failed")
		}
		m.provisionObserver(ctx, rec, state, cause)
	}
	return rec, err
}

// FailInterruptedProvisioning marks sessions whose background start did not
// survive a daemon restart. Without this a row left mid-start reads as
// "starting" forever: nothing is running that could ever finish it.
func (m *Manager) FailInterruptedProvisioning(ctx context.Context) error {
	recs, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("list sessions for interrupted starts: %w", err)
	}
	_, err = m.failInterruptedProvisioningRecords(ctx, recs)
	return err
}

func (m *Manager) failInterruptedProvisioningRecords(ctx context.Context, recs []domain.SessionRecord) ([]domain.SessionRecord, error) {
	var failures []error
	var retries []domain.SessionRecord
	for _, rec := range recs {
		if rec.IsTerminated || rec.IsTaskPreparation || !rec.ProvisionState.IsProvisioning() {
			continue
		}
		if _, err := m.setProvisionState(ctx, rec.ID, domain.SessionProvisionFailed,
			"Orchestrator restarted before this session finished starting"); err != nil {
			failures = append(failures, errors.Errorf("session %s: %w", rec.ID, err))
			retries = append(retries, rec)
		}
	}
	return retries, errors.Join(failures...)
}

// runInBackground runs work outside the caller's request. The seam exists so
// tests can observe a completed spawn without sleeping.
func (m *Manager) runInBackground(work func()) {
	m.backgroundWorkers.Add(1)
	tracked := func() {
		defer m.backgroundWorkers.Done()
		work()
	}
	if m.runBackground != nil {
		m.runBackground(tracked)
		return
	}
	go tracked()
}

// WaitBackgroundWorkers waits for daemon-owned spawn and task-preparation work
// after the daemon context has been cancelled.
func (m *Manager) WaitBackgroundWorkers(ctx context.Context) error {
	return waitForWorkers(ctx, &m.backgroundWorkers)
}

func waitForWorkers(ctx context.Context, workers *sync.WaitGroup) error {
	done := make(chan struct{})
	go func() {
		workers.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Manager) cancelAsyncChatSpawn(ctx context.Context, id domain.SessionID) error {
	m.asyncChatSpawnsMu.Lock()
	run := m.asyncChatSpawns[id]
	m.asyncChatSpawnsMu.Unlock()
	if run != nil {
		run.cancel()
		select {
		case <-run.done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil || !ok || !rec.ProvisionState.IsProvisioning() {
		return err
	}
	_, err = m.setProvisionStateCause(ctx, id, domain.SessionProvisionFailed, "Session start was cancelled", context.Canceled)
	return err
}

func (m *Manager) clearProvisionedWorkspace(ctx context.Context, id domain.SessionID, workspacePath string) {
	cleanupCtx, cancel := spawnRollbackContext(ctx)
	defer cancel()
	rec, ok, err := m.store.GetSession(cleanupCtx, id)
	if err != nil || !ok || rec.Metadata.WorkspacePath != workspacePath {
		return
	}
	rec.Metadata.Branch = ""
	rec.Metadata.WorkspacePath = ""
	rec.Metadata.WorkspaceRepoPath = ""
	if err := m.store.UpdateSession(cleanupCtx, rec); err != nil {
		m.logger.Warn("spawn: clear removed workspace", "sessionID", id, "error", err)
	}
}
