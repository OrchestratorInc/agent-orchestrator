package sessionmanager

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const defaultTaskPreparationTTL = 5 * time.Minute
const maxTaskPreparationsPerProject = 2

// taskPreparation is the daemon-owned speculative worktree behind one opaque
// modal token. The session row reserves the final id and stays hidden until a
// spawn claims it.
type taskPreparation struct {
	record  domain.SessionRecord
	project domain.ProjectRecord
	done    chan struct{}
	cancel  context.CancelFunc
	timer   *time.Timer

	workspace        ports.WorkspaceInfo
	workspaceProject *ports.WorkspaceProjectInfo
	err              error
	promoted         bool
	cancelled        bool
	cleaning         bool

	// agentChoice numbers the page's agent choices, so an overtaken one is not
	// started. Guarded by Manager.taskPreparationsMu.
	agentChoice int
	// cancelAgentStart interrupts a start in progress. Guarded by
	// Manager.taskPreparationsMu; nil until the first start.
	cancelAgentStart     context.CancelFunc
	agentMu              sync.Mutex
	agent                *earlyAgent // guarded by agentMu
	agentBoundDefault    bool        // guarded by agentMu
	agentDefaultRevision uint64      // guarded by agentMu
	systemPromptFile     string      // guarded by agentMu
}

// PrepareTaskWorkspace reserves the final session id and starts only the Git
// worktree work. The agent starts once the page names one (StartTaskAgent);
// project post-create commands still wait for an explicit Start Task action.
func (m *Manager) PrepareTaskWorkspace(ctx context.Context, project domain.ProjectRecord) (domain.TaskPreparationToken, error) {
	if project.ID == "" {
		return "", nil
	}
	m.noteTaskSpawnActivity()
	m.taskPreparationsMu.Lock()
	active := 0
	for _, prep := range m.taskPreparations {
		if prep.project.ID == project.ID {
			active++
		}
	}
	if active >= maxTaskPreparationsPerProject {
		m.taskPreparationsMu.Unlock()
		return "", nil // ordinary Start Task remains available without speculation
	}
	now := m.clock()
	projectID := domain.ProjectID(project.ID)
	// Chat, because only a chat row can own the agent StartTaskAgent starts;
	// the send's own mode replaces it.
	rec := m.seedRecord(ports.SpawnConfig{ProjectID: projectID, Kind: domain.KindWorker, RequestedMode: domain.SessionModeChat}, project.Config, now)
	rec.IsTaskPreparation = true
	rec.ProvisionState = domain.SessionProvisionProvisioning
	rec, err := m.store.CreateSession(ctx, rec)
	if err != nil {
		m.taskPreparationsMu.Unlock()
		return "", errors.Errorf("prepare task workspace: reserve session: %w", err)
	}
	branch := DefaultSpawnBranch(rec.ID, domain.KindWorker, sessionPrefix(project), project.Kind.WithDefault(), m.dataDir)
	rec.Metadata.Branch = branch
	if err := m.store.UpdateSession(ctx, rec); err != nil {
		m.rollbackSpawnSeedRowAfterFailure(ctx, rec.ID)
		m.taskPreparationsMu.Unlock()
		return "", errors.Errorf("prepare task workspace: reserve branch: %w", err)
	}

	prepCtx, cancel := context.WithCancel(m.backgroundContext)
	prep := &taskPreparation{
		record:  rec,
		project: project,
		done:    make(chan struct{}),
		cancel:  cancel,
	}
	token := domain.TaskPreparationToken(rec.ID)
	m.taskPreparations[token] = prep
	m.scheduleTaskPreparationCleanup(token, prep)
	m.taskPreparationsMu.Unlock()

	m.runInBackground(func() { m.createTaskPreparation(prepCtx, prep) })
	return token, nil
}

func (m *Manager) createTaskPreparation(ctx context.Context, prep *taskPreparation) {
	releaseWorkspaceGate := m.acquireWorkspaceGate(domain.ProjectID(prep.project.ID))
	baseRefs := m.refreshDefaultBranchesBestEffort(ctx, prep.project, false)
	ws, workspaceProject, err := m.createSessionWorkspace(ctx, prep.project, ports.SpawnConfig{
		ProjectID:       domain.ProjectID(prep.project.ID),
		Kind:            domain.KindWorker,
		TaskPreparation: domain.TaskPreparationToken(prep.record.ID),
	}, prep.record.ID, prep.record.Metadata.Branch, baseRefs)
	// Persist any partial worktree before rollback: a cancellation can arrive
	// after git has created a path/branch but before Create returned success.
	recordCtx, recordCancel := spawnRollbackContext(ctx)
	defer recordCancel()
	if ws.BaseSHA != "" {
		// Promotion replaces this hidden row's session-facing diff metadata.
		_, recordErr := m.store.SetTaskPreparationBase(recordCtx, prep.record.ID, ws.BaseSHA, ws.BaseRef)
		err = errors.Join(err, recordErr)
	}
	if ws.Path != "" {
		updated, recordErr := m.store.SetSessionProvisionedWorkspace(
			recordCtx, prep.record.ID, ws.Branch, ws.Path, ws.RepoPath, m.clock(),
		)
		err = errors.Join(err, recordErr)
		if err == nil && !updated {
			err = errors.New("preparation row no longer exists")
		}
	}
	if err != nil && (ws.Path != "" || ws.Branch != "" || workspaceProject != nil && len(workspaceProject.Worktrees) > 0) {
		cleanupCtx, cancel := spawnRollbackContext(ctx)
		var cleanupErr error
		if ws.Path != "" || workspaceProject != nil && len(workspaceProject.Worktrees) > 0 {
			cleanupErr = m.destroyPreparedWorkspace(cleanupCtx, ws, workspaceProject)
		}
		if cleanupErr == nil {
			cleanupErr = m.deletePreparedBranches(cleanupCtx, ws, workspaceProject)
		}
		cancel()
		if cleanupErr == nil {
			if ws.Path != "" {
				m.clearProvisionedWorkspace(recordCtx, prep.record.ID, ws.Path)
			}
			ws = ports.WorkspaceInfo{}
			workspaceProject = nil
		} else {
			err = errors.Join(err, cleanupErr)
		}
	}
	prep.workspace = ws
	prep.workspaceProject = workspaceProject
	prep.err = err
	releaseWorkspaceGate()
	if err == nil && ws.Path != "" && workspaceProject == nil {
		precomputeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		if snapErr := filesnapshot.PrecomputeClean(precomputeCtx, ws.Path); snapErr != nil && ctx.Err() == nil {
			m.logger.Debug("task preparation: precompute clean snapshot skipped", "sessionID", prep.record.ID, "error", snapErr)
		}
	}
	close(prep.done)
}

// claimTaskPreparation atomically transfers cleanup ownership to Spawn. An
// absent, expired, or wrong-project token is only a cache miss: Spawn falls
// back to creating its own worktree.
func (m *Manager) claimTaskPreparation(token domain.TaskPreparationToken, projectID domain.ProjectID) *taskPreparation {
	token = domain.TaskPreparationToken(strings.TrimSpace(string(token)))
	if token == "" {
		return nil
	}
	m.taskPreparationsMu.Lock()
	defer m.taskPreparationsMu.Unlock()
	prep := m.taskPreparations[token]
	if prep == nil || prep.cancelled || prep.cleaning || domain.ProjectID(prep.project.ID) != projectID {
		return nil
	}
	delete(m.taskPreparations, token)
	prep.timer.Stop()
	return prep
}

func (m *Manager) promoteTaskPreparation(ctx context.Context, prep *taskPreparation, rec domain.SessionRecord) (domain.SessionRecord, error) {
	updated, err := m.store.PromoteTaskPreparation(ctx, prep.record.ID, rec)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if !updated {
		return domain.SessionRecord{}, errors.New("task preparation is no longer available")
	}
	prep.promoted = true
	return m.getRecord(ctx, prep.record.ID)
}

func (m *Manager) awaitTaskPreparation(ctx context.Context, prep *taskPreparation) (ports.WorkspaceInfo, *ports.WorkspaceProjectInfo, error) {
	select {
	case <-prep.done:
	case <-ctx.Done():
		return ports.WorkspaceInfo{}, nil, ctx.Err()
	}
	return prep.workspace, prep.workspaceProject, prep.err
}

// CancelTaskPreparation is idempotent. Once Spawn has claimed the token,
// cancellation is deliberately ignored so closing the modal cannot delete the
// newly-visible session's worktree.
func (m *Manager) CancelTaskPreparation(ctx context.Context, token domain.TaskPreparationToken) error {
	token = domain.TaskPreparationToken(strings.TrimSpace(string(token)))
	if token == "" {
		return nil
	}
	m.taskPreparationsMu.Lock()
	prep := m.taskPreparations[token]
	if prep == nil {
		m.taskPreparationsMu.Unlock()
		return nil
	}
	if prep.cleaning {
		m.taskPreparationsMu.Unlock()
		return nil
	}
	prep.cancelled = true
	prep.cleaning = true
	prep.timer.Stop()
	prep.cancel()
	m.taskPreparationsMu.Unlock()
	err := m.cleanupTaskPreparation(ctx, prep)
	m.taskPreparationsMu.Lock()
	prep.cleaning = false
	if err == nil {
		if m.taskPreparations[token] == prep {
			delete(m.taskPreparations, token)
		}
	} else if m.taskPreparations[token] == prep {
		m.scheduleTaskPreparationCleanup(token, prep)
	}
	m.taskPreparationsMu.Unlock()
	return err
}

// RenewTaskPreparation restarts an unclaimed preparation's expiry. The new
// chat page that holds one reads and stages its files, so the worktree lasts
// while that page uses it, and for taskPreparationTTL after the last use.
// A claimed, cancelled, or unknown token is ignored.
func (m *Manager) RenewTaskPreparation(token domain.TaskPreparationToken) {
	token = domain.TaskPreparationToken(strings.TrimSpace(string(token)))
	m.taskPreparationsMu.Lock()
	defer m.taskPreparationsMu.Unlock()
	prep := m.taskPreparations[token]
	if prep == nil || prep.cancelled || prep.cleaning || prep.timer == nil {
		return
	}
	// A timer that fired just before this call has already started expiry;
	// rearming it only runs that idempotent cancellation once more.
	prep.timer.Reset(m.taskPreparationTTL)
}

// scheduleTaskPreparationCleanup arms the normal expiry path. Failed cleanup
// uses the same timer so a transient Git or database error never permanently
// consumes the only cleanup handle.
func (m *Manager) scheduleTaskPreparationCleanup(token domain.TaskPreparationToken, prep *taskPreparation) {
	prep.timer = time.AfterFunc(m.taskPreparationTTL, func() {
		cleanupCtx, cleanupCancel := spawnRollbackContext(m.backgroundContext)
		defer cleanupCancel()
		if err := m.CancelTaskPreparation(cleanupCtx, token); err != nil {
			m.logger.Warn("task preparation expiry cleanup failed", "sessionID", prep.record.ID, "error", err)
		}
	})
}

func (m *Manager) cleanupTaskPreparation(ctx context.Context, prep *taskPreparation) error {
	select {
	case <-prep.done:
	case <-ctx.Done():
		return ctx.Err()
	}
	m.interruptTaskAgentStart(prep)
	prep.agentMu.Lock()
	err := m.stopTaskAgent(ctx, prep)
	prep.agentMu.Unlock()
	if err != nil {
		return err
	}
	if prep.workspace.Path != "" || prep.workspaceProject != nil && len(prep.workspaceProject.Worktrees) > 0 {
		if err := m.destroyPreparedWorkspace(ctx, prep.workspace, prep.workspaceProject); err != nil {
			return err
		}
	}
	if err := m.deletePreparedBranches(ctx, prep.workspace, prep.workspaceProject); err != nil {
		return err
	}
	prep.workspace = ports.WorkspaceInfo{}
	prep.workspaceProject = nil
	if prep.promoted {
		rec, ok, err := m.store.GetSession(ctx, prep.record.ID)
		if err != nil {
			return err
		}
		if ok {
			rec.Metadata.WorkspacePath = ""
			rec.Metadata.WorkspaceRepoPath = ""
			if err := m.store.UpdateSession(ctx, rec); err != nil {
				return err
			}
			m.rollbackSpawnSeedRow(ctx, prep.record.ID)
		}
	} else if err := m.deleteTaskPreparation(ctx, prep.record.ID); err != nil {
		return err
	}
	return nil
}

// deleteTaskPreparation deletes a hidden preparation row, then the files an
// early agent start made for that session id: its prompt, skill copies and
// artifact directory. Its attachments go too: a send that failed may already
// have copied its brief's files.
func (m *Manager) deleteTaskPreparation(ctx context.Context, id domain.SessionID) error {
	deleted, err := m.store.DeleteTaskPreparation(ctx, id)
	if err != nil || !deleted {
		return err
	}
	m.cleanupSystemPromptDir(id)
	m.cleanupArtifactDir(id)
	m.cleanupAttachments(ctx, id)
	return nil
}

// returnTaskPreparation gives a claimed preparation that was never promoted back
// to its page, so a retried send finds the files staged in its worktree.
func (m *Manager) returnTaskPreparation(prep *taskPreparation) {
	m.taskPreparationsMu.Lock()
	defer m.taskPreparationsMu.Unlock()
	m.taskPreparations[domain.TaskPreparationToken(prep.record.ID)] = prep
	prep.timer.Reset(m.taskPreparationTTL)
}

func (m *Manager) discardClaimedTaskPreparation(ctx context.Context, prep *taskPreparation) {
	prep.cancel()
	defer m.cleanupSystemPromptDir(prep.record.ID)
	if err := m.cleanupTaskPreparation(ctx, prep); err != nil {
		m.logger.Warn("claimed task preparation cleanup failed", "sessionID", prep.record.ID, "error", err)
		m.taskPreparationsMu.Lock()
		prep.cancelled = true
		token := domain.TaskPreparationToken(prep.record.ID)
		m.taskPreparations[token] = prep
		m.scheduleTaskPreparationCleanup(token, prep)
		m.taskPreparationsMu.Unlock()
	}
}

// CleanupInterruptedTaskPreparations reclaims hidden work from a previous
// daemon run before ordinary session reconciliation can mistake it for a live
// session.
func (m *Manager) CleanupInterruptedTaskPreparations(ctx context.Context) error {
	recs, err := m.store.ListAllSessions(ctx)
	if err != nil {
		return errors.Errorf("list task preparations: %w", err)
	}
	for _, rec := range recs {
		if !rec.IsTaskPreparation {
			continue
		}
		if err := m.cleanupTaskPreparationRecord(ctx, rec); err != nil {
			m.logger.Warn("interrupted task preparation cleanup failed", "sessionID", rec.ID, "error", err)
		}
	}
	return nil
}

func (m *Manager) cleanupTaskPreparationRecord(ctx context.Context, rec domain.SessionRecord) error {
	if m.chat != nil {
		// An early agent outlives the daemon, also one stopped before its
		// controller generation was saved.
		if err := m.clearTaskPreparationChat(ctx, rec.ID); err != nil {
			return err
		}
	}
	ws, err := m.workspaceFor(ctx, rec)
	if err != nil {
		return err
	}
	ws.BaseSHA = rec.Metadata.DiffBaseSHA
	rows, err := m.store.ListSessionWorktrees(ctx, rec.ID)
	if err != nil {
		return err
	}
	project, err := m.loadSessionProject(ctx, rec)
	if err != nil {
		return err
	}
	if project.Kind.WithDefault() == domain.ProjectKindWorkspace {
		// Git may have completed an add before its session_worktrees upsert.
		// A missing child row makes the parent appear clean when that nested
		// child is ignored by the parent repo. Preserve the entire preparation
		// until every possible nested worktree has a durable cleanup handle.
		if err := m.requireCompletePreparedWorkspaceProject(ctx, project, rows); err != nil {
			return err
		}
	}
	if len(rows) > 0 {
		infos, err := m.sessionWorktreeRowsToRepoInfos(ctx, project, rec, rows)
		if err != nil {
			return err
		}
		workspaceProject := &ports.WorkspaceProjectInfo{Worktrees: infos}
		if err := m.destroyPreparedWorkspace(ctx, ws, workspaceProject); err != nil {
			return err
		}
		if err := m.deletePreparedBranches(ctx, ws, workspaceProject); err != nil {
			return err
		}
	} else if ws.Path != "" {
		if err := m.workspace.Destroy(ctx, ws); err != nil {
			return err
		}
		if err := m.deletePreparedBranches(ctx, ws, nil); err != nil {
			return err
		}
	} else if err := m.deletePreparedBranches(ctx, ws, nil); err != nil {
		return err
	}
	return m.deleteTaskPreparation(ctx, rec.ID)
}

func (m *Manager) requireCompletePreparedWorkspaceProject(ctx context.Context, project domain.ProjectRecord, rows []domain.SessionWorktreeRecord) error {
	paths := make(map[string]string, len(rows))
	for _, row := range rows {
		paths[row.RepoName] = row.WorktreePath
	}
	rootPath := paths[domain.RootWorkspaceRepoName]
	if rootPath == "" {
		return errors.Errorf("prepared workspace project %q has no durable root worktree row; preserving partial worktrees", project.ID)
	}
	children, err := m.store.ListWorkspaceRepos(ctx, project.ID)
	if err != nil {
		return err
	}
	for _, child := range children {
		if child.GitStatus.WithDefault() != domain.GitStatusReady {
			continue
		}
		path := paths[child.Name]
		if path == "" {
			return errors.Errorf("prepared workspace project %q has no durable worktree row for child %q; preserving parent", project.ID, child.Name)
		}
		if filepath.Clean(path) != filepath.Join(rootPath, filepath.FromSlash(child.RelativePath)) {
			return errors.Errorf("prepared workspace project %q has an unexpected worktree path for child %q; preserving parent", project.ID, child.Name)
		}
	}
	return nil
}

func (m *Manager) destroyPreparedWorkspace(ctx context.Context, ws ports.WorkspaceInfo, project *ports.WorkspaceProjectInfo) error {
	if project == nil {
		filesnapshot.InvalidatePreparedClean(ws.Path)
		return m.workspace.Destroy(ctx, ws)
	}
	for i := len(project.Worktrees) - 1; i >= 0; i-- {
		row := project.Worktrees[i]
		if row.Path == "" {
			continue
		}
		info := workspaceInfoFromRepoInfo(row)
		// CreationSHA fences branch deletion, but an unknown creation SHA must
		// not disable Destroy's unregistered-nonempty directory guard.
		info.BaseSHA = firstNonEmptyString(row.CreationSHA, row.BaseSHA)
		if err := m.workspace.Destroy(ctx, info); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) deletePreparedBranches(ctx context.Context, ws ports.WorkspaceInfo, project *ports.WorkspaceProjectInfo) error {
	cleaner, ok := m.workspace.(ports.WorkspacePreparationBranchCleaner)
	if !ok {
		return nil
	}
	if project == nil {
		return cleaner.DeletePreparedBranch(ctx, ws)
	}
	for _, row := range project.Worktrees {
		info := workspaceInfoFromRepoInfo(row)
		info.BaseSHA = row.CreationSHA
		if err := cleaner.DeletePreparedBranch(ctx, info); err != nil {
			return err
		}
	}
	return nil
}
