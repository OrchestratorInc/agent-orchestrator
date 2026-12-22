package sessionmanager

import (
	"cmp"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/botrepos"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/scratch"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionenv"
)

// The bot path's own kill, restore, resume and cleanup. Each mirrors its
// project counterpart for what a bot session has (a chat controller, or for a
// worker switched to Terminal UI a terminal, and a folder of worktrees) and
// skips what it does not (imports, forks, Cloud moves, workspace projects,
// reviewers). A worker's terminal launches, probes and stops through the
// shared terminal code, which takes the bot's env and prompt from its
// launchSource.

// killBot ends a bot session. The caller holds the kill operation and has
// checked for interface transitions. A worker's folder is removed unless it
// holds uncommitted work (for a scratch worker, any files of its own); the
// home session's folder of read-only copies stays
// until the bot is deleted.
func (m *Manager) killBot(ctx context.Context, rec domain.SessionRecord) (KillResult, error) {
	id := rec.ID
	m.stopPreviewBestEffort(ctx, id)
	m.destroyBrowserBestEffort(ctx, id)
	if err := m.stopSessionController(ctx, rec); err != nil {
		return KillResult{}, errors.Errorf("kill %s: runtime: %w", id, err)
	}
	if err := m.terminateReviewer(ctx, id, "cancelled by worker session termination"); err != nil {
		return KillResult{}, errors.Errorf("kill %s: reviewer: %w", id, err)
	}
	folder := rec.Metadata.WorkspacePath
	if err := m.recordTermination(ctx, id, true); err != nil {
		return KillResult{}, err
	}
	if folder == "" || rec.Kind == domain.KindBot {
		// Nothing to free: no folder yet, or the home session's copies, which
		// belong to the bot and are removed with it.
		m.recordSettledWorkspaceCleanup(ctx, rec, domain.DispositionNotApplicable)
		return KillResult{}, nil
	}
	_, refusal := m.cleanupBotOne(ctx, rec)
	if refusal.refused() {
		if err := m.recordWorkspaceCleanupResult(ctx, rec, refusal, false); err != nil {
			m.logger.Warn("record preserved workspace", "sessionID", id, "error", err)
		}
		return KillResult{}, nil
	}
	m.recordSettledWorkspaceCleanup(ctx, rec, domain.DispositionRemoved)
	return KillResult{Freed: true}, nil
}

// cleanupBotOne removes a terminated bot session's folder: each repo's
// cleanup steps, then its worktrees. Uncommitted changes in any worktree keep
// the folder; nothing is forced. A scratch worker's folder follows the scratch
// rule (removeBotScratch).
func (m *Manager) cleanupBotOne(ctx context.Context, rec domain.SessionRecord) (ports.WorkspaceReclaim, cleanupRefusal) {
	return m.cleanupBotSession(ctx, rec, false)
}

// cleanupBotSession is cleanupBotOne with releaseAgentState, set when the
// session or its bot is being deleted, so nothing will restore its agent's
// conversation and that state no longer keeps a scratch folder.
func (m *Manager) cleanupBotSession(ctx context.Context, rec domain.SessionRecord, releaseAgentState bool) (ports.WorkspaceReclaim, cleanupRefusal) {
	folder := rec.Metadata.WorkspacePath
	if _, err := os.Stat(folder); errors.Is(err, os.ErrNotExist) {
		return ports.WorkspaceReclaimAlreadyAbsent, cleanupRefusal{}
	}
	release, closeErr := m.beginShellTerminalTeardown(ctx, rec.ID)
	if closeErr != nil {
		m.logger.Warn("bot cleanup: shell terminal still open", "sessionID", rec.ID, "error", closeErr)
		return ports.WorkspaceReclaimRemoved, refusedShellTerminalOpen
	}
	if release != nil {
		defer release()
	}
	src, srcErr := m.sessionSource(ctx, rec)
	botGone := errors.Is(srcErr, domain.ErrBotNotFound)
	savedSteps := false
	if botGone {
		// A folder kept when its bot was deleted carries the cleanup steps
		// saved for it then.
		saved, ok, err := loadPendingBotCleanup(folder)
		if err != nil {
			m.logger.Warn("bot cleanup: cannot read the saved cleanup steps; keeping the folder", "sessionID", rec.ID, "error", err)
			return ports.WorkspaceReclaimRemoved, refusedTeardownFailed
		}
		if ok {
			src, srcErr, savedSteps = saved, nil, true
		}
	}
	if srcErr != nil && !errors.Is(srcErr, domain.ErrBotNotFound) {
		// Without the bot's repos their cleanup steps cannot run; keep the
		// folder so a later cleanup runs them. Only a deleted bot's folder is
		// removed without them, as there is nothing left to read them from.
		m.logger.Warn("bot cleanup: cannot load the bot's repos; keeping the folder", "sessionID", rec.ID, "error", srcErr)
		return ports.WorkspaceReclaimRemoved, refusedTeardownFailed
	}
	if srcErr == nil {
		if err := m.runBotPreRemove(src); err != nil {
			m.logger.Warn("bot cleanup: repo cleanup step failed; keeping the folder", "sessionID", rec.ID, "error", err)
			return ports.WorkspaceReclaimRemoved, cleanupRefusalFor(err)
		}
	}
	// The folder's copies of the session's attachments go with it; keep
	// them in durable storage first, like a project session's teardown.
	if err := m.importAttachments(ctx, rec); err != nil {
		m.logger.Warn("bot cleanup: attachment preservation failed; keeping the folder", "sessionID", rec.ID, "error", err)
		return ports.WorkspaceReclaimRemoved, refusedAttachmentsFailed
	}
	teardown, cancel := context.WithTimeout(context.WithoutCancel(ctx), killTeardownBudget)
	defer cancel()
	if rec.Kind == domain.KindWorker && !botFolderHasWorktrees(folder) {
		if refusal := m.removeBotScratch(teardown, rec, releaseAgentState); refusal.refused() {
			return ports.WorkspaceReclaimRemoved, refusal
		}
		m.botCleanupAgentWorkspace(teardown, rec, src, srcErr == nil && !savedSteps)
		if errors.Is(srcErr, domain.ErrBotNotFound) {
			// A deleted bot's folder goes once the last kept folder in it does.
			_ = os.Remove(filepath.Dir(folder))
		}
		return ports.WorkspaceReclaimRemoved, cleanupRefusal{}
	}
	if err := m.botWorkspace().Destroy(teardown, folder, false); err != nil {
		if errors.Is(err, botrepos.ErrDirty) {
			return ports.WorkspaceReclaimRemoved, refusedDirty
		}
		m.logger.Warn("bot cleanup: folder teardown failed", "sessionID", rec.ID, "folder", folder, "error", err)
		return ports.WorkspaceReclaimRemoved, refusedTeardownFailed
	}
	m.botCleanupAgentWorkspace(teardown, rec, src, srcErr == nil && !savedSteps)
	if err := removePendingBotCleanup(folder); err != nil {
		m.logger.Warn("bot cleanup: remove saved cleanup steps", "sessionID", rec.ID, "error", err)
	}
	if botGone {
		// The deleted bot's folder goes once the last kept folder in it does;
		// Remove fails while anything else is still in it.
		_ = os.Remove(filepath.Dir(folder))
	}
	return ports.WorkspaceReclaimRemoved, cleanupRefusal{}
}

// pendingBotCleanup is what a kept worker folder's cleanup needs once its bot
// is deleted: each repo's cleanup steps and the repos' environment.
type pendingBotCleanup struct {
	Env   map[string]string       `json:"env,omitempty"`
	Repos []pendingBotCleanupRepo `json:"repos"`
}

type pendingBotCleanupRepo struct {
	BotID     domain.BotID        `json:"botID"`
	Setup     domain.BotRepoSetup `json:"setup"`
	Name      string              `json:"name"`
	Path      string              `json:"path"`
	PreRemove []string            `json:"preRemove"`
}

// pendingBotCleanupPath sits beside the session folder, in the bot's folder,
// so it is not in the agent's working folder and goes with the bot folder.
func pendingBotCleanupPath(folder string) string {
	return filepath.Join(filepath.Dir(folder), ".cleanup-"+filepath.Base(folder)+".json")
}

// savePendingBotCleanup keeps a kept worker folder's cleanup steps for after
// its bot is deleted. Nothing is written when no repo has steps.
func savePendingBotCleanup(src SessionSource) error {
	saved := pendingBotCleanup{Env: src.Env}
	for _, repo := range src.Repos {
		if len(repo.Setup.PreRemove) > 0 && repo.Setup.Trusted(string(src.Bot.ID), repo.Path) {
			saved.Repos = append(saved.Repos, pendingBotCleanupRepo{Name: repo.Name, Path: repo.Path, BotID: src.Bot.ID, Setup: repo.Setup})
		}
	}
	if len(saved.Repos) == 0 {
		return nil
	}
	data, err := json.Marshal(saved)
	if err != nil {
		return err
	}
	return os.WriteFile(pendingBotCleanupPath(src.Folder), data, 0o600)
}

func loadPendingBotCleanup(folder string) (SessionSource, bool, error) {
	data, err := os.ReadFile(pendingBotCleanupPath(folder))
	if errors.Is(err, os.ErrNotExist) {
		return SessionSource{}, false, nil
	}
	if err != nil {
		return SessionSource{}, false, err
	}
	var saved pendingBotCleanup
	if err := json.Unmarshal(data, &saved); err != nil {
		return SessionSource{}, false, err
	}
	src := SessionSource{Kind: domain.KindWorker, Folder: folder, Env: saved.Env}
	for _, repo := range saved.Repos {
		src.Bot.ID = repo.BotID
		src.Repos = append(src.Repos, SourceRepo{
			Repo:  botrepos.Repo{Name: repo.Name, Path: repo.Path},
			Setup: repo.Setup,
		})
	}
	return src, true, nil
}

func removePendingBotCleanup(folder string) error {
	err := os.Remove(pendingBotCleanupPath(folder))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// removeBotScratch removes a scratch worker's folder by the rule project
// scratch sessions follow: a folder holding only AO's own files (agent hook
// config and the like) is removed, and anything else is the user's work and
// keeps the folder, recorded as preserved. Scratch work has no git to keep it,
// so it is never deleted: archive, bot delete and session cleanup all keep it.
func (m *Manager) removeBotScratch(ctx context.Context, rec domain.SessionRecord, releaseAgentState bool) cleanupRefusal {
	// The scratch scan does not read the record of what preparing the folder
	// added (hooks, skills, the record itself), so remove those first: they
	// are Orchestrator's, not the agent's work.
	err := m.botWorkspace().ReleaseOwned(rec.Metadata.WorkspacePath)
	var ws *scratch.Workspace
	if err == nil {
		ws, err = scratch.New(scratch.Options{ManagedRoot: m.botWorkspace().Root()})
	}
	if err == nil {
		_, err = ws.DestroyReclaim(ctx, ports.WorkspaceInfo{
			Path:              rec.Metadata.WorkspacePath,
			SessionID:         rec.ID,
			ReleaseAgentState: releaseAgentState,
		})
	}
	switch {
	case err == nil:
		return cleanupRefusal{}
	case errors.Is(err, ports.ErrWorkspaceDirty):
		return refusedDirty
	default:
		m.logger.Warn("bot cleanup: scratch folder teardown failed", "sessionID", rec.ID, "folder", rec.Metadata.WorkspacePath, "error", err)
		return refusedTeardownFailed
	}
}

// botFolderHasWorktrees reports a session folder holding at least one repo
// worktree. A worker's folder without one is a scratch folder.
func botFolderHasWorktrees(folder string) bool {
	entries, err := os.ReadDir(folder)
	if err != nil {
		// Unreadable: take the worktree path, which never deletes user work
		// without git's say.
		return true
	}
	for _, entry := range entries {
		if entry.IsDir() && isLinkedWorktree(filepath.Join(folder, entry.Name())) {
			return true
		}
	}
	return false
}

// runBotPreRemove runs each repo's cleanup steps in its worktree, like a
// project's preRemove. A step without its own limit runs until it ends.
func (m *Manager) runBotPreRemove(src SessionSource) error {
	// Cleanup belongs to the daemon, not the request or its teardown deadline.
	ctx := m.backgroundContext
	for _, repo := range src.Repos {
		if len(repo.Setup.PreRemove) == 0 || !repo.Setup.Trusted(string(src.Bot.ID), repo.Path) {
			continue
		}
		dir := filepath.Join(src.Folder, repo.Name)
		if _, err := os.Stat(dir); err != nil {
			continue
		}
		env := agentlaunch.MergeEnv(src.Env, map[string]string{
			"AO_SOURCE_TREE_PATH": repo.Path,
			"AO_WORKTREE_PATH":    dir,
		})
		for index, step := range repo.Setup.PreRemove {
			command, timeout := scriptStepTimeout(step, 0)
			if strings.TrimSpace(command) == "" {
				continue
			}
			out := &cleanupOutput{}
			stepCtx, cancel := ctx, context.CancelFunc(func() {})
			if timeout > 0 {
				stepCtx, cancel = context.WithTimeout(ctx, timeout)
			}
			err := runCleanupStep(stepCtx, dir, command, env, out)
			timedOut := err != nil && timeout > 0 && errors.Is(stepCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil
			cancel()
			if timedOut {
				err = &stepTimeoutError{timeout: timeout, cause: err}
			}
			if err != nil {
				m.logger.Warn("bot cleanup step failed", "repo", repo.Name, "step", index+1,
					"error", err, "output", agentlaunch.RedactValues(strings.TrimSpace(string(out.tail)), env))
				if ctx.Err() != nil {
					err = ctx.Err()
				}
				return &cleanupStepError{step: index + 1, cause: err}
			}
		}
	}
	return nil
}

// botCleanupAgentWorkspace lets the agent drop what it kept for the folder.
func (m *Manager) botCleanupAgentWorkspace(ctx context.Context, rec domain.SessionRecord, src SessionSource, haveSource bool) {
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return
	}
	cleaner, ok := agent.(workspaceCleaner)
	if !ok {
		return
	}
	env := spawnEnv(rec.ID, "", rec.IssueID, m.dataDir, nil)
	if haveSource {
		if resolved, err := m.botLaunchEnv(rec, src); err == nil {
			env = resolved
		}
	}
	if err := cleaner.CleanupWorkspace(ctx, ports.WorkspaceHookConfig{
		DataDir:       m.dataDir,
		Env:           env,
		SessionID:     string(rec.ID),
		WorkspacePath: rec.Metadata.WorkspacePath,
	}); err != nil {
		m.logger.Warn("bot cleanup: agent cleanup failed", "sessionID", rec.ID, "error", err)
	}
}

// restoreBot brings a terminated bot session back in its folder, from its bot
// as it is now. The caller holds the restore operation.
func (m *Manager) restoreBot(ctx context.Context, rec domain.SessionRecord) (RestoreResult, error) {
	id := rec.ID
	releaseHarness, err := m.beginHarnessUse(rec.Harness)
	if err != nil {
		return RestoreResult{}, errors.Errorf("restore %s: %w", id, err)
	}
	defer releaseHarness()
	if !rec.IsTerminated {
		return RestoreResult{}, errors.Errorf("restore %s: %w", id, ErrNotRestorable)
	}
	if rec.Metadata.WorkspacePath == "" || (!botInTerminal(rec) && strings.TrimSpace(rec.Metadata.ProviderConversationID) == "") {
		return RestoreResult{}, errors.Errorf("restore %s: %w", id, ErrIncompleteHandle)
	}
	src, err := m.placeBotSessionLocked(ctx, rec)
	if err != nil {
		return RestoreResult{}, errors.Errorf("restore %s: workspace: %w", id, err)
	}
	return m.relaunchBot(ctx, "restore", rec, src, false, botResume{})
}

// botInTerminal reports a bot worker switched to Terminal UI. Its runtime is
// a terminal like a project session's, so it launches, probes and stops
// through the shared terminal paths; everything else stays on the bot path.
func botInTerminal(rec domain.SessionRecord) bool {
	return domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeTUI
}

// relaunchBot starts a placed bot session's controller in its interface:
// the bot path's Chat, or for a worker in Terminal UI the shared terminal
// launch, which takes the bot's env and system prompt from its launch source.
func (m *Manager) relaunchBot(ctx context.Context, operation string, rec domain.SessionRecord, src SessionSource, forceFresh bool, opts botResume) (RestoreResult, error) {
	if !botInTerminal(rec) {
		return m.resumeBot(ctx, operation, rec, src, opts)
	}
	var restart *ports.RuntimeHandle
	if handle := runtimeHandle(rec.Metadata); handle.ID != "" && !rec.IsTerminated {
		restart = &handle
	}
	return m.relaunchSessionWithPolicyAndGeneration(ctx, operation, rec, domain.ProjectRecord{}, workspaceInfo(rec), restart,
		forceFresh, opts.requireNativeHistory, opts.generation,
		cmp.Or(opts.historyPolicy, domain.SessionInterfaceTransitionHistoryStrict), nil)
}

// resumeBotRecord is the bot path of resumeAgentRecordWithReservedGeneration:
// an existing, not terminated, bot session starts its chat again.
func (m *Manager) resumeBotRecord(ctx context.Context, operation string, rec domain.SessionRecord, forceFresh, requireNativeHistory bool, reservedGeneration string) (RestoreResult, error) {
	if rec.Metadata.WorkspacePath == "" {
		return RestoreResult{}, errors.Errorf("%s %s: %w", operation, rec.ID, ErrIncompleteHandle)
	}
	// A worker in Terminal UI needs no Chat conversation: the terminal launch
	// handles a fresh start and a missing native id itself.
	if !botInTerminal(rec) {
		if forceFresh {
			rec.Metadata.ProviderConversationID = ""
		} else if strings.TrimSpace(rec.Metadata.ProviderConversationID) == "" {
			return RestoreResult{}, errors.Errorf("%s %s: %w", operation, rec.ID, ErrIncompleteHandle)
		}
	}
	src, err := m.placeBotSessionLocked(ctx, rec)
	if err != nil {
		return RestoreResult{}, relaunchFailed("workspace", errors.Errorf("%s %s: workspace: %w", operation, rec.ID, err))
	}
	return m.relaunchBot(ctx, operation, rec, src, forceFresh, botResume{
		requireNativeHistory: requireNativeHistory,
		generation:           reservedGeneration,
	})
}

// placeBotSession rebuilds a bot session's source and makes sure its folder
// and worktrees are there. A home session's REPOS.md is written again from
// the bot's repos. A home session first drops copies of repos the bot
// no longer has under that name, then its copies move to their repo's default
// branch. A worker worktree made again here gets its repo's setup, as at
// spawn. A copy that cannot be moved (it holds changes, say) only warns when
// starting the session, so a home session still starts; with strictRefresh it
// fails, for a caller that must not go on with stale copies.
func (m *Manager) placeBotSession(ctx context.Context, rec domain.SessionRecord, strictRefresh bool) (SessionSource, error) {
	src, err := m.sessionSource(ctx, rec)
	if err != nil {
		return SessionSource{}, err
	}
	if !samePathString(src.Folder, rec.Metadata.WorkspacePath) {
		return SessionSource{}, errors.Errorf("session folder %s is not where its bot keeps it", rec.Metadata.WorkspacePath)
	}
	// Before anything below writes into the folder (setup markers, the folder
	// itself): a folder replaced by a symlink must not lead a write outside.
	if err := m.botWorkspace().CheckFolder(src.Folder); err != nil {
		return SessionSource{}, err
	}
	if src.Kind == domain.KindBot {
		// Stale copies go first, so a removed repo's copy no longer sits
		// where REPOS.md is written. A stale copy that cannot be removed
		// cleanly is kept; Ensure then reports one that is in the way of a
		// current repo.
		reconcileErr := m.botWorkspace().Reconcile(ctx, src.Folder, src.WorkRepos())
		// REPOS.md next, so it is current even when a stale copy was kept.
		if err := m.writeBotHomeFiles(src); err != nil {
			return SessionSource{}, errors.Join(err, reconcileErr)
		}
		if reconcileErr != nil {
			if strictRefresh {
				// A copy of a removed repo still in the folder (it has local
				// changes, say) would let the bot read it as one of its repos.
				return SessionSource{}, errors.Errorf("remove stale repo copies: %w", reconcileErr)
			}
			m.logger.Warn("bot home: stale repo copies kept", "sessionID", rec.ID, "error", reconcileErr)
		}
	}
	if src.Kind != domain.KindBot {
		// A worker worktree about to be made owes its setup until that setup
		// succeeds. The marker is written first, so neither a failed attempt
		// nor a daemon exit between the two can leave a worktree without it.
		if err := os.MkdirAll(src.Folder, 0o750); err != nil {
			return SessionSource{}, errors.Errorf("create session folder: %w", err)
		}
		for _, repo := range src.Repos {
			if _, err := os.Lstat(filepath.Join(src.Folder, repo.Name)); !errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err := markBotSetupPending(src.Folder, repo.Name); err != nil {
				return SessionSource{}, errors.Errorf("repo %s: %w", repo.Name, err)
			}
		}
	}
	placed, err := m.botWorkspace().Ensure(ctx, src.Folder, src.WorkRepos())
	if err != nil {
		return SessionSource{}, err
	}
	if src.Kind != domain.KindBot {
		for _, repo := range placed {
			if !botSetupPending(src.Folder, repo.Name) {
				continue
			}
			if err := m.provisionBotRepos(ctx, src, map[string]bool{repo.Name: true}); err != nil {
				return SessionSource{}, errors.Errorf("repo setup: %w", err)
			}
			if err := os.Remove(botSetupMarker(src.Folder, repo.Name)); err != nil && !errors.Is(err, os.ErrNotExist) {
				return SessionSource{}, errors.Errorf("repo %s: %w", repo.Name, err)
			}
		}
	}
	if src.Kind == domain.KindBot {
		if err := m.botWorkspace().Refresh(ctx, src.Folder, src.WorkRepos()); err != nil {
			if strictRefresh {
				return SessionSource{}, errors.Errorf("refresh repo copies: %w", err)
			}
			m.logger.Warn("bot home: refresh repo copies", "sessionID", rec.ID, "error", err)
		}
	}
	return src, nil
}

// placeBotSessionLocked is placeBotSession for a start (restore, resume): a
// home session is placed under its per-home lock, like SyncBotHome, so its
// copies, REPOS.md and the folder's record are written by one caller at a
// time.
func (m *Manager) placeBotSessionLocked(ctx context.Context, rec domain.SessionRecord) (SessionSource, error) {
	if rec.Kind == domain.KindBot {
		defer m.lockBotHome(rec.ID)()
	}
	return m.placeBotSession(ctx, rec, false)
}

// botSetupMarker is the file that says a worker worktree still needs its
// repo's setup. It sits in the session folder, beside the worktree.
func botSetupMarker(folder, repo string) string {
	return filepath.Join(folder, botrepos.SetupMarkerPrefix+repo)
}

func markBotSetupPending(folder, repo string) error {
	return os.WriteFile(botSetupMarker(folder, repo), nil, 0o600)
}

func botSetupPending(folder, repo string) bool {
	_, err := os.Stat(botSetupMarker(folder, repo))
	return err == nil
}

func samePathString(a, b string) bool {
	return filepath.Clean(a) == filepath.Clean(b)
}

// botResume carries resumeBot's options.
type botResume struct {
	requireNativeHistory bool
	reconnectOnly        bool
	generation           string
	awakeTarget          *domain.AwakeAgentTarget
	// historyPolicy is an interface switch's; empty is strict.
	historyPolicy domain.SessionInterfaceTransitionHistoryPolicy
}

// resumeBot reattaches a bot session to its provider conversation: the bot
// path's copy of resumeChatController, without imports or project roots. A
// resume that fails is reported, never replaced with a fresh conversation.
func (m *Manager) resumeBot(ctx context.Context, operation string, rec domain.SessionRecord, src SessionSource, opts botResume) (RestoreResult, error) {
	if m.chat == nil {
		return RestoreResult{}, errors.Errorf("%s %s: %w: chat mode is not available in this build",
			operation, rec.ID, ports.ErrChatUnsupported)
	}
	releaseCodexAdmission, err := m.acquireCodexControllerAdmission(ctx, rec.Harness)
	if err != nil {
		return RestoreResult{}, relaunchFailed("controller admission", errors.Errorf("%s %s: %w", operation, rec.ID, err))
	}
	defer releaseCodexAdmission()

	systemPrompt := m.botSystemPrompt(ctx, src, rec.ID, rec.RequestedOutput, true)
	env, err := m.botLaunchEnv(rec, src)
	if err != nil {
		return RestoreResult{}, relaunchFailed("launch environment", errors.Errorf("%s %s: %w", operation, rec.ID, err))
	}
	if agent, ok := m.agents.Agent(rec.Harness); ok {
		m.augmentAgentRuntimeEnv(agent, env)
		if !opts.reconnectOnly {
			if err := m.botWorkspace().Track(src.Folder, func() error {
				m.syncSkills(ctx, agent, rec.ID, src.Folder, env)
				return nil
			}); err != nil {
				m.logger.Warn("bot resume: record prepared files", "sessionID", rec.ID, "error", err)
			}
		}
	}

	historyMode := ports.ChatHistoryImport
	var providerHandoff *domain.ChatProviderHandoff
	if opts.requireNativeHistory {
		historyMode = ports.ChatHistoryRequired
		providerHandoff, err = m.prepareLiveChatProviderHandoff(ctx, rec)
	} else {
		providerHandoff, err = m.prepareRecoveredChatProviderHandoff(ctx, rec)
	}
	if err != nil {
		return RestoreResult{}, relaunchFailed("provider ownership", errors.Errorf("%s %s: recover provider ownership: %w", operation, rec.ID, err))
	}
	freshIfMissing := !opts.requireNativeHistory && !opts.reconnectOnly && providerHandoff == nil && m.providerNeverPersisted(ctx, rec)
	branch := ""
	if src.Kind == domain.KindWorker && len(src.Repos) > 0 {
		branch = src.Repos[0].Branch
	}
	var completionErr error
	if err := m.versionMoveStage(ctx, rec.ID, domain.VersionMoveStarting); err != nil {
		return RestoreResult{}, err
	}
	_, err = m.chat.StartChat(ctx, ChatStart{
		AwakeReconnectTarget:    opts.awakeTarget,
		ReconnectOnly:           opts.reconnectOnly,
		SessionID:               rec.ID,
		Kind:                    rec.Kind,
		Harness:                 rec.Harness,
		DataDir:                 m.dataDir,
		WorkspacePath:           src.Folder,
		Env:                     env,
		Model:                   rec.Metadata.Model,
		Effort:                  rec.Metadata.Effort,
		Permissions:             rec.Metadata.Permissions,
		SystemPrompt:            systemPrompt,
		MCPServers:              m.aoMCPServers(ctx, rec.Harness, env),
		ExpectedControllerOwner: rec.ControllerOwner(),
		PrepareControllerEnv: func(launchCtx context.Context, expected domain.SessionControllerOwner) (map[string]string, error) {
			prepared, launchEnv, prepareErr := m.prepareChatControllerEnv(launchCtx, rec, src.Env, expected)
			if prepareErr != nil {
				return nil, prepareErr
			}
			launchEnv[sessionenv.EnvBotID] = string(src.Bot.ID)
			if agent, ok := m.agents.Agent(rec.Harness); ok {
				m.augmentAgentRuntimeEnv(agent, launchEnv)
			}
			rec = prepared
			return launchEnv, nil
		},
		ProviderConversationID:             rec.Metadata.ProviderConversationID,
		FreshIfProviderConversationMissing: freshIfMissing,
		ProviderHandoff:                    providerHandoff,
		ControllerGeneration:               opts.generation,
		HistoryMode:                        historyMode,
		HistoryPolicy:                      cmp.Or(opts.historyPolicy, domain.SessionInterfaceTransitionHistoryStrict),
		ControllerReady: func(started ChatStarted) (ChatControllerCommit, error) {
			metadata := rec.Metadata
			metadata.WorkspacePath = src.Folder
			metadata.WorkspaceRepoPath = src.RepoPath()
			if branch != "" {
				metadata.Branch = branch
			}
			if freshIfMissing && started.ProviderConversationID != rec.Metadata.ProviderConversationID {
				if err := m.replaceUnpersistedChatProvider(ctx, rec, started.ProviderConversationID); err != nil {
					completionErr = err
					return ChatControllerCommit{}, err
				}
				rec.Metadata.ProviderConversationID = started.ProviderConversationID
				freshIfMissing = false
			}
			metadata.ProviderConversationID = started.ProviderConversationID
			metadata.ControllerGeneration = started.ControllerGeneration
			committedConversation, commitErr := m.markChatControllerSpawned(
				ctx, rec.ID, metadata, started.Conversation, started.ProviderBoundary,
				started.CommitProviderHistory, providerHandoff, started.LiveReconnect,
			)
			if commitErr == nil {
				providerHandoff = nil
			}
			completionErr = commitErr
			return ChatControllerCommit{
				Conversation: committedConversation,
				ControllerOwner: chatControllerOwner(
					rec, rec.Harness, started.ProviderConversationID, started.ControllerGeneration,
				),
			}, completionErr
		},
	})
	if err != nil {
		if completionErr != nil {
			m.stopChatBestEffort(ctx, rec.ID)
			return RestoreResult{}, relaunchFailed("record launch", errors.Errorf("%s %s: completed: %w", operation, rec.ID, completionErr))
		}
		if !errors.Is(err, ports.ErrChatRecoveryInconclusive) && !m.chat.HasLiveChatController(rec.ID) {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			err = errors.Join(err, m.versionMoveStage(cleanup, rec.ID, domain.VersionMoveRetry))
		}
		m.requireChatLogin(ctx, rec.ID, err)
		return RestoreResult{}, relaunchFailed("chat start", errors.Errorf("%s %s: resume chat: %w", operation, rec.ID, agentlaunch.RedactError(err, src.Env)))
	}
	restored, err := m.getRecord(ctx, rec.ID)
	if err != nil {
		return RestoreResult{}, errors.Errorf("%w: load resumed chat after native start: %w", ports.ErrChatRecoveryInconclusive, err)
	}
	return RestoreResult{Session: restored, Mode: RestoreModeNative}, nil
}

// reconnectBot is the bot path of ReconnectAwakeAgent and the startup health
// check: it only attaches to a provider conversation that is still there.
func (m *Manager) reconnectBot(ctx context.Context, operation string, rec domain.SessionRecord, target *domain.AwakeAgentTarget) error {
	src, err := m.sessionSource(ctx, rec)
	if err != nil {
		return errors.Errorf("%s %s: %w", operation, rec.ID, err)
	}
	_, err = m.resumeBot(ctx, operation, rec, src, botResume{reconnectOnly: true, awakeTarget: target})
	return err
}

// checkBotSessionHealth is the bot path of checkSessionHealth. It observes a
// bot session's chat controller and never builds anything.
func (m *Manager) checkBotSessionHealth(ctx context.Context, rec domain.SessionRecord) error {
	if rec.Metadata.WorkspacePath == "" {
		// The daemon stopped before the spawn placed the session's folder.
		m.rollbackSpawnSeedRow(ctx, rec.ID)
		return nil
	}
	if botInTerminal(rec) {
		return m.checkTerminalHealth(ctx, rec)
	}
	if m.chat == nil {
		return errors.WithStack(ports.ErrChatUnsupported)
	}
	if m.chat.HasLiveChatController(rec.ID) {
		return nil
	}
	if rec.Metadata.ProviderConversationID == "" {
		return errors.Errorf("check session %s: %w", rec.ID, ErrIncompleteHandle)
	}
	err := m.reconnectBot(ctx, "check session", rec, nil)
	if errors.Is(err, ports.ErrChatHostNotRunning) {
		return m.recordAgentExited(ctx, rec)
	}
	return err
}

// reconcileBot is the bot path of reconcileLive: a live bot session whose
// chat is gone starts it again in its folder. A failure keeps the session and
// its conversation, shown as stopped, for Resume to retry.
func (m *Manager) reconcileBot(ctx context.Context, rec domain.SessionRecord) error {
	if rec.ProvisionState.WithDefault() != domain.SessionProvisionReady {
		return nil
	}
	if rec.Metadata.WorkspacePath == "" {
		m.rollbackSpawnSeedRow(ctx, rec.ID)
		return nil
	}
	if botInTerminal(rec) {
		if survived, err := m.terminalSurvived(ctx, rec); err != nil || survived {
			return err
		}
	}
	_, err := m.resumeBotRecord(ctx, "reconcile", rec, false, false, "")
	if err == nil {
		return nil
	}
	if errors.Is(err, ports.ErrChatRecoveryInconclusive) {
		return errors.Errorf("reconcile %s: preserve detached Chat provider: %w", rec.ID, err)
	}
	committed, preserveErr := m.preserveFailedReconcileRelaunch(ctx, rec)
	if preserveErr != nil {
		return errors.Errorf("reconcile %s: relaunch failed and commit state became uncertain: %w", rec.ID, errors.Join(err, preserveErr))
	}
	if committed {
		return nil
	}
	return errors.Errorf("reconcile %s: relaunch controller: %w", rec.ID, err)
}

// botSessionRuntimeEnv is the bot path of SessionRuntimeEnv.
func (m *Manager) botSessionRuntimeEnv(ctx context.Context, rec domain.SessionRecord) (map[string]string, error) {
	src, err := m.sessionSource(ctx, rec)
	if err != nil {
		if errors.Is(err, domain.ErrBotNotFound) {
			return m.runtimeEnvForHarness(rec.ID, "", rec.IssueID, nil, rec.Harness)
		}
		return nil, err
	}
	return m.botLaunchEnv(rec, src)
}

// SyncBotHome makes a running home session's folder match its bot's repos:
// REPOS.md listing them, a read-only copy of each repo at its default branch,
// and none of a repo the bot no longer has. A copy that cannot be moved to its
// default branch is an error, so a caller does not go on with stale copies. A
// home session that is not running only gets its REPOS.md rewritten, if its
// folder is still there; the rest is placed when it next starts.
func (m *Manager) SyncBotHome(ctx context.Context, id domain.SessionID) error {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok || rec.Kind != domain.KindBot || !m.isBotSession(rec) {
		return nil
	}
	// Two quick messages, or a message and an invocation, must not refresh
	// the same copies (or write the same REPOS.md) at once.
	defer m.lockBotHome(id)()
	if rec.IsTerminated {
		return m.rewriteStoppedBotReposFile(ctx, rec)
	}
	if _, err := m.placeBotSession(ctx, rec, true); err != nil {
		return errors.Errorf("sync bot home %s: %w", id, err)
	}
	return nil
}

// WriteBotHomeFiles rewrites a home session's REPOS.md and OBJECTIVE.md from
// its bot as it is now, running or not, when its folder is there. Unlike
// SyncBotHome it leaves the repo copies alone, so a change to the bot's
// objective reaches the home at once without refreshing every copy. A missing
// folder is left missing: the next start makes it and writes both files.
func (m *Manager) WriteBotHomeFiles(ctx context.Context, id domain.SessionID) error {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return err
	}
	if !ok || rec.Kind != domain.KindBot || !m.isBotSession(rec) || rec.Metadata.WorkspacePath == "" {
		return nil
	}
	defer m.lockBotHome(id)()
	if _, err := os.Stat(rec.Metadata.WorkspacePath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	src, err := m.sessionSource(ctx, rec)
	if err != nil {
		return errors.Errorf("write bot home files %s: %w", id, err)
	}
	if !samePathString(src.Folder, rec.Metadata.WorkspacePath) {
		return errors.Errorf("write bot home files %s: session folder %s is not where its bot keeps it", id, rec.Metadata.WorkspacePath)
	}
	if err := m.botWorkspace().CheckFolder(src.Folder); err != nil {
		return errors.Errorf("write bot home files %s: %w", id, err)
	}
	if err := m.writeBotHomeFiles(src); err != nil {
		return errors.Errorf("write bot home files %s: %w", id, err)
	}
	return nil
}

// rewriteStoppedBotReposFile rewrites a stopped home session's REPOS.md when
// its folder is still there, so the file is never stale on disk. A missing
// folder is left missing: the next start makes it.
func (m *Manager) rewriteStoppedBotReposFile(ctx context.Context, rec domain.SessionRecord) error {
	if rec.Metadata.WorkspacePath == "" {
		return nil
	}
	if _, err := os.Stat(rec.Metadata.WorkspacePath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	src, err := m.sessionSource(ctx, rec)
	if err != nil {
		return errors.Errorf("sync bot home %s: %w", rec.ID, err)
	}
	if !samePathString(src.Folder, rec.Metadata.WorkspacePath) {
		return errors.Errorf("sync bot home %s: session folder %s is not where its bot keeps it", rec.ID, rec.Metadata.WorkspacePath)
	}
	if err := m.botWorkspace().CheckFolder(src.Folder); err != nil {
		return errors.Errorf("sync bot home %s: %w", rec.ID, err)
	}
	// A removed repo's copy is dropped first, as when the home is placed, so
	// it never sits where REPOS.md is written. One that cannot go is kept.
	if err := m.botWorkspace().Reconcile(ctx, src.Folder, src.WorkRepos()); err != nil {
		m.logger.Warn("bot home: stale repo copies kept", "sessionID", rec.ID, "error", err)
	}
	if err := m.writeBotHomeFiles(src); err != nil {
		return errors.Errorf("sync bot home %s: %w", rec.ID, err)
	}
	return nil
}

// RemoveBotFolders removes a bot's folder when the bot is deleted, the way
// archiving removes a session's: each worker's folder goes through the same
// cleanup as a kill, running its repos' cleanup steps again, so a folder whose
// steps failed or that holds uncommitted work is kept. Each kept folder is
// recorded on its session for `ao session cleanup`, and the bot folder stays
// around them. The home session's copies and folders no session owns are
// removed last, never forced.
func (m *Manager) RemoveBotFolders(ctx context.Context, bot domain.BotID) error {
	dir, err := m.botWorkspace().BotDir(string(bot))
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	kept := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		folder := filepath.Join(dir, entry.Name())
		rec, ok, getErr := m.store.GetSession(ctx, domain.SessionID(entry.Name()))
		if getErr != nil {
			return errors.Errorf("load session %s: %w", entry.Name(), getErr)
		}
		if ok && rec.Kind != domain.KindBot && rec.Metadata.WorkspacePath != "" {
			// A deleted bot's sessions are never restored, so their agents'
			// conversations no longer keep a folder.
			if _, refusal := m.cleanupBotSession(ctx, rec, true); refusal.refused() {
				kept++
				// The bot row goes next; keep the folder's cleanup steps so a
				// later cleanup still runs them.
				// If they cannot be saved the delete stops here, before the bot
				// row goes, so it can be retried.
				src, srcErr := m.sessionSource(ctx, rec)
				if srcErr != nil {
					return errors.Errorf("load cleanup steps of session %s: %w", rec.ID, srcErr)
				}
				if err := m.botWorkspace().CheckFolder(src.Folder); err != nil {
					// Teardown refuses this folder every time, so it is never
					// removed without its steps; nothing to save for later.
					m.logger.Warn("bot delete: not saving cleanup steps of a kept folder", "sessionID", rec.ID, "error", err)
				} else if err := savePendingBotCleanup(src); err != nil {
					return errors.Errorf("save cleanup steps of session %s: %w", rec.ID, err)
				}
				m.logger.Warn("bot delete: worker folder kept", "bot", bot, "sessionID", rec.ID, "reason", refusal.reason)
				if recErr := m.recordWorkspaceCleanupResult(ctx, rec, refusal, false); recErr != nil {
					m.logger.Warn("record kept bot session folder", "sessionID", rec.ID, "error", recErr)
				}
				continue
			}
			m.recordSettledWorkspaceCleanup(ctx, rec, domain.DispositionRemoved)
			continue
		}
		// The home session's copies, or a folder no session owns. The home
		// chat's attachments are kept in durable storage first.
		if ok {
			if err := m.importAttachments(ctx, rec); err != nil {
				kept++
				m.logger.Warn("bot delete: attachment preservation failed; keeping the folder", "bot", bot, "sessionID", rec.ID, "error", err)
				if recErr := m.recordWorkspaceCleanupResult(ctx, rec, refusedAttachmentsFailed, false); recErr != nil {
					m.logger.Warn("record kept bot session folder", "sessionID", rec.ID, "error", recErr)
				}
				continue
			}
		}
		if err := m.botWorkspace().Destroy(ctx, folder, false); err != nil {
			kept++
			m.logger.Warn("bot delete: session folder kept", "bot", bot, "folder", folder, "error", err)
			if !ok {
				continue
			}
			// A home session's kill recorded nothing to clean, since its
			// folder waited for this delete; record why it is kept so
			// `ao session cleanup` retries it.
			refusal := refusedTeardownFailed
			if errors.Is(err, botrepos.ErrDirty) {
				refusal = refusedDirty
			}
			if recErr := m.recordWorkspaceCleanupResult(ctx, rec, refusal, false); recErr != nil {
				m.logger.Warn("record kept bot session folder", "sessionID", rec.ID, "error", recErr)
			}
		}
	}
	if kept > 0 {
		// The bot folder stays around the kept folders.
		return nil
	}
	_, err = m.botWorkspace().DestroyBot(ctx, string(bot))
	return err
}
