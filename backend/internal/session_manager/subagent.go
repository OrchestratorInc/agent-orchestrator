package sessionmanager

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/dirseed"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/forkseed"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

const maxSubagentNameLength = 60

// ErrSubagentInvalid reports a subagent spawn the daemon refuses.
var ErrSubagentInvalid = errors.New("cannot start a subagent")

type subagentLaunch struct {
	cfg          ports.SpawnConfig
	project      domain.ProjectRecord
	record       domain.SessionRecord
	systemPrompt string
}

func (m *Manager) spawnSubagent(ctx context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	fail := func(err error) (domain.SessionRecord, int, int, error) {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w", err)
	}
	if m.chat == nil {
		return fail(errors.Errorf("%w: chat mode is not available in this build", ports.ErrChatUnsupported))
	}
	tabChat := cfg.OpensTabChat() && caller.From(ctx) == ""
	if strings.TrimSpace(cfg.Prompt) == "" && !tabChat {
		return fail(errors.Errorf("%w: it needs a task", ErrSubagentInvalid))
	}
	if cfg.RequestedMode == domain.SessionModeTUI || cfg.Fork != nil || cfg.Transfer != nil || cfg.TaskPreparation != "" || cfg.AutomationRunID != nil {
		return fail(errors.Errorf("%w: it is always a new chat", ErrSubagentInvalid))
	}
	if cfg.ClientRequestID != "" {
		existing, found, err := m.store.GetSessionByClientRequestID(ctx, cfg.ClientRequestID)
		if err != nil {
			return fail(err)
		}
		if found {
			rec, err := replayClientRequest(existing, cfg.ClientRequestHash)
			return rec, 0, 0, err
		}
	}
	parent, found, err := m.store.GetSession(ctx, cfg.ParentSessionID)
	if err != nil {
		return fail(errors.Errorf("load parent session %s: %w", cfg.ParentSessionID, err))
	}
	switch {
	case !found || parent.IsTerminated:
		return fail(errors.Errorf("%w: start it from a running session", ErrSubagentInvalid))
	case cfg.SenderSessionID == parent.ID && !cfg.AwaitSubagent && domain.NormalizeSessionMode(parent.Mode) == domain.SessionModeTUI && !m.harnessSemanticAcceptance(parent.Harness):
		return fail(errors.Errorf("%w: its result cannot be delivered to this terminal. Start it with `ao subagent start --wait`, or have the user switch the session to Chat", ErrSubagentInvalid))
	case ports.InRemovedCloudSandbox(parent.Metadata.WorkspacePath):
		return fail(ports.ErrCloudSandboxRemoved)
	}
	if _, err := m.sessionWorkspace(ctx, parent); err != nil {
		return fail(err)
	}
	project, err := m.loadProject(ctx, parent.ProjectID)
	if err != nil {
		return fail(err)
	}
	if cfg.IsolateSubagent && (parent.ProjectID == "" || project.Kind.WithDefault() != domain.ProjectKindSingleRepo) {
		return fail(errors.Errorf("%w: only a session in a single-repository project can give it a worktree; start it in the shared folder", ErrSubagentInvalid))
	}
	parentView, err := m.sessionProjectView(ctx, project, parent)
	if err != nil {
		return fail(err)
	}
	cfg.ProjectID, cfg.RequestedMode = parent.ProjectID, domain.SessionModeChat
	settings, err := m.parentSettings(ctx, parent)
	if err != nil {
		return fail(err)
	}
	if settings.PlanMode && !tabChat {
		return fail(errors.Errorf("%w: this session is in plan mode", ErrSubagentInvalid))
	}
	if cfg.Harness == "" {
		cfg.Harness = parent.Harness
	}
	NoteSpawnHarness(ctx, cfg.Harness)
	if cfg.Harness == parent.Harness {
		if cfg.AgentConfig.Model == "" {
			cfg.AgentConfig.Model = settings.Model
			if !cfg.EffortOverride && cfg.AgentConfig.Effort == "" {
				cfg.AgentConfig.Effort = settings.ReasoningEffort
			}
		}
		if cfg.AgentAccountID == "" && m.agentAccounts != nil {
			if cfg.AgentAccountID, err = m.agentAccounts.SessionAccountID(ctx, parent.ID, parent.Harness); err != nil {
				return fail(err)
			}
		}
	}
	releaseHarness, err := m.beginHarnessUse(cfg.Harness)
	if err != nil {
		return fail(err)
	}
	handedOff := false
	defer func() {
		if !handedOff {
			releaseHarness()
		}
	}()
	if _, ok := m.agents.Agent(cfg.Harness); !ok {
		return fail(errors.Errorf("%w: %q", ErrUnknownHarness, cfg.Harness))
	}
	if err := validateSpawnModel(cfg.Harness, cfg.AgentConfig.Model); err != nil {
		return fail(errors.Errorf("%w: %s", ErrUnsupportedModel, err.Error()))
	}
	parentMode, err := m.modeOutsideV2(ctx, parent, settings.ApprovalMode)
	if err != nil {
		return fail(err)
	}
	ceiling := m.childPermissionCeiling(parentMode, cfg.Harness, project.Config)
	NoteSpawnParent(ctx, parent.Kind)
	NoteSpawnPermissions(ctx, cfg.AgentConfig.Permissions, ceiling)
	cfg.AgentConfig.Permissions, err = clampPermission(
		cfg.Harness, cfg.AgentConfig.Permissions, "", ceiling, m.chatPermissionModes(ctx, cfg.Harness))
	if err != nil {
		return fail(err)
	}
	if cfg.AgentConfig, err = m.resolveAgentConfig(ctx, cfg, project.Config); err != nil {
		return fail(err)
	}
	cfg.AgentConfigResolved = true
	env, err := m.chatPreflightEnv(cfg, project.Config.Env)
	if err != nil {
		return fail(err)
	}
	if err := m.preflightChat(ctx, cfg.Harness, cfg.AgentConfig.Permissions, env); err != nil {
		return fail(agentlaunch.RedactError(err, project.Config.Env))
	}
	if strings.TrimSpace(cfg.DisplayName) == "" && !tabChat {
		cfg.DisplayName = subagentName(cfg.Prompt)
	}

	seed := m.seedRecord(cfg, project.Config, m.clock())
	seed.ParentSessionID, seed.StartedByUser = parent.ID, tabChat
	seed.BrowserTemporary = cfg.BrowserTemporary || parent.BrowserTemporary
	seed.ProvisionState = domain.SessionProvisionProvisioning
	seed.Metadata.Permissions = cfg.AgentConfig.Permissions
	seed.Metadata.Model, seed.Metadata.Effort = cfg.AgentConfig.Model, cfg.AgentConfig.Effort
	seed.AutoReviewEnabled, seed.AutoInjectReview, seed.AutoInjectCI, seed.TerminateOnPRMerge = false, false, false, false
	rec, fresh, err := m.createSubagent(ctx, seed)
	if err != nil {
		return fail(err)
	}
	if !fresh {
		replay, err := replayClientRequest(rec, cfg.ClientRequestHash)
		return replay, 0, 0, err
	}
	id := rec.ID
	rollback := func(stage, err error) (domain.SessionRecord, int, int, error) {
		m.rollbackSpawnSeedRowAfterFailure(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, stage, err)
	}
	if m.agentAccounts != nil {
		if err := m.agentAccounts.BindSession(ctx, id, cfg.Harness, cfg.AgentAccountID); err != nil {
			return rollback(ErrSpawnAgentAccount, err)
		}
	}
	systemPrompt, err := m.subagentSystemPrompt(ctx, parentView, cfg.ProjectID, id, subagentRole(tabChat, cfg.IsolateSubagent))
	if err != nil {
		return rollback(ErrSpawnPrompt, err)
	}
	m.markFreshSessionStatusReady(id)
	if !tabChat {
		if _, err := m.chat.QueueChatPrompt(ctx, id, cfg.Prompt, ports.PromptSender{SessionID: cfg.SenderSessionID}); err != nil {
			return rollback(ErrSpawnDeliverPrompt, err)
		}
	}
	if rec, err = m.setProvisionState(ctx, id, domain.SessionProvisionProvisioning, ""); err != nil {
		return rollback(ErrSpawnCreate, err)
	}
	if cfg.ClientRequestID != "" {
		if err := m.store.CommitClientRequestSession(ctx, id); err != nil {
			return rollback(ErrSpawnCommit, err)
		}
	}
	NoteSpawnLaunch(ctx, domain.SessionModeChat, true)
	bg, cancel := context.WithTimeout(m.backgroundContext, postCreateBudget(asyncChatSpawnBudget, project.Config.PostCreate))
	bg = carrySpawnTrace(ctx, bg)
	done, _ := m.registerAsyncChatStart(id, cancel)
	handedOff = true
	launch := subagentLaunch{cfg: cfg, project: project, record: rec, systemPrompt: systemPrompt}
	m.runInBackground(func() {
		defer func() {
			releaseHarness()
			cancel()
			done()
		}()
		if err := m.startSubagent(bg, launch); err != nil {
			m.failAsyncChatSpawn(bg, id, agentlaunch.RedactError(err, project.Config.Env))
		}
	})
	return rec, len(cfg.Prompt), len(systemPrompt), nil
}

func (m *Manager) registerAsyncChatStart(id domain.SessionID, cancel context.CancelFunc) (done func(), ok bool) {
	run := &asyncChatSpawnRun{cancel: cancel, done: make(chan struct{})}
	m.asyncChatSpawnsMu.Lock()
	defer m.asyncChatSpawnsMu.Unlock()
	if _, running := m.asyncChatSpawns[id]; running {
		return func() {}, false
	}
	m.asyncChatSpawns[id] = run
	return func() {
		m.asyncChatSpawnsMu.Lock()
		if m.asyncChatSpawns[id] == run {
			delete(m.asyncChatSpawns, id)
		}
		close(run.done)
		m.asyncChatSpawnsMu.Unlock()
	}, true
}

func subagentName(prompt string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(prompt), "\n")
	if utf8.RuneCountInString(line) <= maxSubagentNameLength {
		return line
	}
	return strings.TrimSpace(string([]rune(line)[:maxSubagentNameLength-1])) + "…"
}

func (m *Manager) createSubagent(ctx context.Context, seed domain.SessionRecord) (domain.SessionRecord, bool, error) {
	m.subagentMu.Lock()
	defer m.subagentMu.Unlock()
	parent, found, err := m.store.GetSession(ctx, seed.ParentSessionID)
	if err != nil {
		return domain.SessionRecord{}, false, err
	}
	if !found || parent.IsTerminated || m.sessionEnding(parent.ID) {
		return domain.SessionRecord{}, false, errors.Errorf("%w: start it from a running session", ErrSubagentInvalid)
	}
	if seed.ClientRequestID != "" {
		return m.store.CreateClientRequestSession(ctx, seed)
	}
	rec, err := m.store.CreateSession(ctx, seed)
	return rec, true, err
}

func (m *Manager) sessionEnding(id domain.SessionID) bool {
	m.agentOpMu.Lock()
	defer m.agentOpMu.Unlock()
	operation := m.agentOperations[id]
	return operation == agentOperationKill || operation == agentOperationRetire
}

// sessionWorkspace is the folder rec works in: its own, or for a subagent that has none the nearest ancestor's.
func (m *Manager) sessionWorkspace(ctx context.Context, rec domain.SessionRecord) (ports.WorkspaceInfo, error) {
	seen := make(map[domain.SessionID]bool)
	for rec.BorrowsWorkspace() {
		if seen[rec.ID] {
			return ports.WorkspaceInfo{}, errors.Errorf("%w: cycle in subagent parents at %s", ErrSubagentInvalid, rec.ID)
		}
		seen[rec.ID] = true
		parent, found, err := m.store.GetSession(ctx, rec.ParentSessionID)
		if err != nil {
			return ports.WorkspaceInfo{}, err
		}
		if !found || parent.IsTerminated {
			return ports.WorkspaceInfo{}, errors.Errorf("%w: the session it works for has ended", ErrSubagentInvalid)
		}
		rec = parent
	}
	ws, err := m.workspaceFor(ctx, rec)
	if err != nil {
		return ports.WorkspaceInfo{}, err
	}
	missing, err := workspacePathMissing(ws.Path)
	if err != nil {
		return ports.WorkspaceInfo{}, errors.Errorf("read the folder of session %s: %w", rec.ID, err)
	}
	if ws.Path == "" || missing {
		return ports.WorkspaceInfo{}, errors.Errorf("%w: session %s has no folder to work in", ErrSubagentInvalid, rec.ID)
	}
	return ws, nil
}

func (m *Manager) startSubagent(ctx context.Context, in subagentLaunch) error {
	id := in.record.ID
	if err := ctx.Err(); err != nil {
		return wrapSpawnStage(id, ErrSpawnCreate, err)
	}
	// A Stop that came before this start could be cancelled has ended the session.
	if rec, err := m.getRecord(ctx, id); err != nil || rec.IsTerminated {
		return wrapSpawnStage(id, ErrSpawnCreate, errors.Join(err, ErrTerminated))
	}
	ws, err := m.sessionWorkspace(ctx, in.record)
	if err != nil {
		return wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	if in.cfg.IsolateSubagent {
		if ws, err = m.createSubagentWorktree(ctx, in, ws.Path); err != nil {
			return err
		}
		if in.record, err = m.getRecord(ctx, id); err != nil {
			return err
		}
	}
	releaseCodex, err := m.acquireCodexControllerAdmission(ctx, in.cfg.Harness)
	if err != nil {
		return wrapSpawnStage(id, ErrChatController, err)
	}
	defer releaseCodex()
	env, err := m.runtimeEnvForHarness(id, in.record.ProjectID, "", in.project.Config.Env, in.cfg.Harness)
	if err != nil {
		return wrapSpawnStage(id, ErrChatController, err)
	}
	systemPromptFile, err := m.prepareSystemPromptFile(id, in.cfg.Harness, in.systemPrompt)
	if err != nil {
		return wrapSpawnStage(id, ErrSpawnSystemPrompt, err)
	}
	if agent, ok := m.agents.Agent(in.cfg.Harness); ok {
		m.augmentAgentRuntimeEnv(agent, env)
		if err := m.prepareSubagentWorkspace(ctx, agent, in, ws.Path, systemPromptFile, env); err != nil {
			return wrapSpawnStage(id, ErrSpawnPrepare, err)
		}
	}
	owner := in.record
	owner.ID = ws.SessionID
	directories, err := m.restoredWorkspaceProjectDirectories(ctx, owner, in.project, ws.Path)
	if err != nil {
		return wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	var commitErr error
	routeTracker := newChatRouteEnvTracker(ctx, in.cfg.Harness, ws.Path, env)
	_, err = m.chat.StartChat(ctx, ChatStart{
		SessionID:               id,
		ProjectID:               in.record.ProjectID,
		Kind:                    domain.KindSubagent,
		Harness:                 in.cfg.Harness,
		DataDir:                 m.dataDir,
		WorkspacePath:           ws.Path,
		Env:                     env,
		Model:                   in.cfg.AgentConfig.Model,
		Effort:                  in.cfg.AgentConfig.Effort,
		Permissions:             in.cfg.AgentConfig.Permissions,
		SystemPrompt:            in.systemPrompt,
		AdditionalDirectories:   directories,
		MCPServers:              m.sessionMCPServers(ctx, in.cfg.Harness, domain.KindSubagent, in.record.ProjectID, ws.Path, env),
		ExpectedControllerOwner: in.record.ControllerOwner(),
		PrepareControllerEnv: func(launchCtx context.Context, expected domain.SessionControllerOwner) (map[string]string, error) {
			prepared, launchEnv, prepareErr := m.prepareChatControllerEnv(launchCtx, in.record, in.project.Config.Env, expected)
			if prepareErr != nil {
				return nil, errors.Errorf("%w: %w", ErrSpawnBrowser, prepareErr)
			}
			if agent, ok := m.agents.Agent(in.cfg.Harness); ok {
				m.augmentAgentRuntimeEnv(agent, launchEnv)
			}
			routeTracker.update(launchCtx, in.cfg.Harness, launchEnv)
			in.record = prepared
			return launchEnv, nil
		},
		ControllerReady: func(started ChatStarted) (ChatControllerCommit, error) {
			metadata := in.record.Metadata
			metadata.Prompt = in.cfg.Prompt
			metadata.ProviderConversationID = started.ProviderConversationID
			metadata.ControllerGeneration = started.ControllerGeneration
			conversation, err := m.markChatControllerSpawned(
				ctx, id, metadata, started.Conversation, started.ProviderBoundary,
				started.CommitProviderHistory, nil, started.LiveReconnect)
			commitErr = err
			if commitErr == nil && !started.LiveReconnect {
				m.recordChatUsageRoute(id, in.cfg.Harness, started.ProviderConversationID, started.ControllerGeneration, routeTracker.current())
			}
			return ChatControllerCommit{
				Conversation: conversation,
				ControllerOwner: chatControllerOwner(
					in.record, in.cfg.Harness, started.ProviderConversationID, started.ControllerGeneration),
			}, err
		},
	})
	if commitErr != nil {
		return wrapSpawnStage(id, ErrSpawnCommit, commitErr)
	}
	if err != nil {
		return wrapSpawnStage(id, ErrChatController, err)
	}
	if err := m.chat.DrainChatQueue(ctx, id); err != nil {
		return wrapSpawnStage(id, ErrSpawnDeliverPrompt, err)
	}
	_, err = m.setProvisionState(ctx, id, domain.SessionProvisionReady, "")
	return err
}

// createSubagentWorktree gives a subagent its own worktree and branch at source's last commit.
func (m *Manager) createSubagentWorktree(ctx context.Context, in subagentLaunch, source string) (ports.WorkspaceInfo, error) {
	id := in.record.ID
	head, err := forkseed.Capture(ctx, source, "")
	if err != nil {
		return ports.WorkspaceInfo{}, wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	defer m.acquireWorkspaceGate(in.record.ProjectID)()
	ws, _, err := m.createForkWorkspace(ctx, &ports.SpawnFork{StartPoint: head}, ports.WorkspaceConfig{
		ProjectID: in.record.ProjectID, SessionID: id, Kind: domain.KindWorker, SessionPrefix: sessionPrefix(in.project),
		Branch: DefaultSpawnBranch(id, domain.KindWorker, sessionPrefix(in.project), domain.ProjectKindSingleRepo, m.dataDir),
	})
	if err != nil {
		if ws.Path != "" {
			m.cleanupAsyncChatWorkspace(ctx, id, ws, nil)
		}
		return ports.WorkspaceInfo{}, wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	if _, err := cloneForkDependencies(ctx, source, ws.Path); err != nil && !errors.Is(err, dirseed.ErrCloneUnsupported) {
		m.logger.Warn("subagent: clone dependencies; setup will install them", "workspace", ws.Path, "err", err)
	}
	m.markForkWorkspace(ws.Path)
	if err := m.provisionWorkspace(ctx, in.project, id, ws.Path); err != nil {
		m.cleanupAsyncChatWorkspace(ctx, id, ws, nil)
		return ports.WorkspaceInfo{}, wrapSpawnStage(id, ErrWorkspaceProvision, err)
	}
	updated, err := m.store.SetSessionProvisionedWorkspace(ctx, id, ws.Branch, ws.Path, ws.RepoPath, m.clock())
	if err == nil && !updated {
		err = ErrNotFound
	}
	if err != nil {
		m.cleanupAsyncChatWorkspace(ctx, id, ws, nil)
		return ports.WorkspaceInfo{}, wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	return ws, nil
}

// prepareSubagentWorkspace installs the agent's hooks in a folder another session owns, so a failure removes nothing.
func (m *Manager) prepareSubagentWorkspace(ctx context.Context, agent ports.Agent, in subagentLaunch, folder, systemPromptFile string, env map[string]string) error {
	hooks := ports.WorkspaceHookConfig{
		SessionID: string(in.record.ID), WorkspacePath: folder, DataDir: m.dataDir, Env: env, Config: in.cfg.AgentConfig,
		ChatMode: !in.record.BorrowsWorkspace(),
	}
	// Cursor keeps one instructions file per folder, which would replace the owner's; its Chat driver passes them itself.
	if in.cfg.Harness != domain.HarnessCursor {
		hooks.SystemPrompt, hooks.SystemPromptFile = in.systemPrompt, systemPromptFile
	}
	if err := agent.GetAgentHooks(ctx, hooks); err != nil {
		return errors.Errorf("install hooks: %w", err)
	}
	if launcher, ok := agent.(preLauncher); ok {
		if err := launcher.PreLaunch(ctx, ports.LaunchConfig{
			DataDir: m.dataDir, SessionID: string(in.record.ID), WorkspacePath: folder,
			Config: in.cfg.AgentConfig, Permissions: in.cfg.AgentConfig.Permissions, Env: env,
		}); err != nil {
			return errors.Errorf("pre-launch: %w", err)
		}
	}
	m.syncSkills(ctx, agent, in.record.ID, folder, env)
	return nil
}

func (m *Manager) resumeSubagent(ctx context.Context, operation string, rec domain.SessionRecord, requireNativeHistory, reconnectOnly bool, generation string) (RestoreResult, error) {
	if strings.TrimSpace(rec.Metadata.ProviderConversationID) == "" {
		return RestoreResult{}, errors.Errorf("%s %s: %w", operation, rec.ID, ErrIncompleteHandle)
	}
	ws, err := m.sessionWorkspace(ctx, rec)
	if err != nil {
		return RestoreResult{}, errors.Errorf("%s %s: %w", operation, rec.ID, err)
	}
	project, err := m.loadProject(ctx, rec.ProjectID)
	if err != nil {
		return RestoreResult{}, errors.Errorf("%s %s: %w", operation, rec.ID, err)
	}
	if rec.BorrowsWorkspace() {
		ws.Branch = ""
	}
	return m.resumeChatController(ctx, operation, rec, project, ws, requireNativeHistory, reconnectOnly,
		generation)
}

// stopIncompatibleSubagent stops the host of a V2 orchestrator's subagent
// launched before it lost the edit limit, which can never be adopted, and
// leaves the subagent stopped and resumable.
func (m *Manager) stopIncompatibleSubagent(ctx context.Context, rec domain.SessionRecord) error {
	if err := persistenthost.Shutdown(ctx, m.dataDir, string(rec.ID)); err != nil {
		return errors.Errorf("stop subagent %s launched with an old configuration: %w", rec.ID, err)
	}
	return m.recordAgentExited(ctx, rec)
}

func (m *Manager) checkSubagentHealth(ctx context.Context, rec domain.SessionRecord) error {
	if m.chat == nil {
		return errors.WithStack(ports.ErrChatUnsupported)
	}
	if m.chat.HasLiveChatController(rec.ID) {
		return nil
	}
	_, err := m.resumeSubagent(ctx, "check session", rec, false, true, "")
	if errors.Is(err, persistenthost.ErrIncompatible) {
		return m.stopIncompatibleSubagent(ctx, rec)
	}
	if errors.Is(err, ports.ErrChatHostNotRunning) || errors.Is(err, ErrSubagentInvalid) || errors.Is(err, ErrIncompleteHandle) {
		return m.recordAgentExited(ctx, rec)
	}
	return err
}

// EndSubagent terminates one subagent and those below it.
func (m *Manager) EndSubagent(ctx context.Context, id domain.SessionID) error {
	_, err := m.Kill(ctx, id)
	return err
}

// EndSubagents terminates the subagents id started, deepest first.
func (m *Manager) EndSubagents(ctx context.Context, id domain.SessionID) error {
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil || !found {
		return err
	}
	// A start either finishes before this list or sees the session ending.
	m.subagentMu.Lock()
	subagents, err := m.subagentsOf(ctx, rec)
	m.subagentMu.Unlock()
	if err != nil {
		return err
	}
	var errs []error
	for _, child := range subagents {
		if !child.IsTerminated {
			_, err := m.Kill(ctx, child.ID)
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) subagentsOf(ctx context.Context, rec domain.SessionRecord) ([]domain.SessionRecord, error) {
	var recs []domain.SessionRecord
	var err error
	if rec.ProjectID == "" {
		recs, err = m.store.ListAllSessions(ctx)
	} else {
		recs, err = m.store.ListSessions(ctx, rec.ProjectID)
	}
	return slices.DeleteFunc(recs, func(child domain.SessionRecord) bool {
		return child.Kind != domain.KindSubagent || child.ParentSessionID != rec.ID
	}), err
}

func (m *Manager) parentSettings(ctx context.Context, parent domain.SessionRecord) (domain.ConversationSettings, error) {
	settings := domain.ConversationSettings{
		Model: parent.Metadata.Model, ReasoningEffort: parent.Metadata.Effort, ApprovalMode: parent.Metadata.Permissions,
	}
	if store, ok := m.store.(conversationSettingsStore); ok && domain.NormalizeSessionMode(parent.Mode) == domain.SessionModeChat {
		conversation, err := store.ConversationForSession(ctx, parent.ID)
		if err != nil && !errors.Is(err, domain.ErrNoConversation) {
			return domain.ConversationSettings{}, errors.Errorf("load parent conversation %s: %w", parent.ID, err)
		}
		if saved := conversation.Settings; err == nil {
			settings.PlanMode = saved.PlanMode
			if saved.Model != "" {
				settings.Model, settings.ReasoningEffort = saved.Model, saved.ReasoningEffort
			}
			mode, err := m.savedApprovalMode(ctx, parent.Kind, conversation)
			if err != nil {
				return domain.ConversationSettings{}, err
			}
			if mode != "" {
				settings.ApprovalMode = mode
			}
		}
	}
	if settings.ApprovalMode == "" {
		settings.ApprovalMode = ports.PermissionModeAuto
	}
	settings.ApprovalMode = domain.PortablePermissionMode(parent.Harness, parent.Metadata.LimitPermission(parent.Harness, settings.ApprovalMode))
	return settings, nil
}

// savedApprovalMode is the mode a chat saved. One that Orchestrator V2 replaced
// is still the user's in V1, before the orchestrator restarts in it, and always
// a subagent's: V2 no longer sets a subagent's mode.
func (m *Manager) savedApprovalMode(ctx context.Context, kind domain.SessionKind, conversation domain.ConversationRecord) (domain.PermissionMode, error) {
	if conversation.ReplacedApprovalMode == nil {
		return conversation.Settings.ApprovalMode, nil
	}
	if kind == domain.KindOrchestrator {
		mode, err := m.readOrchestratorMode(ctx)
		if err != nil {
			return "", err
		}
		if mode == domain.OrchestratorModeV2 {
			return conversation.Settings.ApprovalMode, nil
		}
	}
	return *conversation.ReplacedApprovalMode, nil
}

// modeOutsideV2 is the mode a subagent's parent gives it as a ceiling: for an
// orchestrator V2 bypassed, the mode V2 replaced. The bypass is safe only behind
// the orchestrator's shell allow-list, which its subagents do not have.
func (m *Manager) modeOutsideV2(ctx context.Context, parent domain.SessionRecord, mode domain.PermissionMode) (domain.PermissionMode, error) {
	store, ok := m.store.(conversationSettingsStore)
	if parent.Kind != domain.KindOrchestrator || !ok {
		return mode, nil
	}
	conversation, err := store.ConversationForSession(ctx, parent.ID)
	if errors.Is(err, domain.ErrNoConversation) {
		return mode, nil
	}
	if err != nil {
		return "", errors.Errorf("load parent conversation %s: %w", parent.ID, err)
	}
	if conversation.ReplacedApprovalMode == nil {
		return mode, nil
	}
	return domain.PortablePermissionMode(parent.Harness,
		parent.Metadata.LimitPermission(parent.Harness, cmp.Or(*conversation.ReplacedApprovalMode, parent.Metadata.Permissions, ports.PermissionModeAuto))), nil
}

// actsForV2Orchestrator reports a V2 orchestrator, or a subagent whose parents
// lead to one. An unreadable parent or mode is an error, never a "no".
func (m *Manager) actsForV2Orchestrator(ctx context.Context, id domain.SessionID) (bool, error) {
	seen := map[domain.SessionID]bool{}
	for !seen[id] {
		seen[id] = true
		rec, ok, err := m.store.GetSession(ctx, id)
		if err != nil {
			return false, errors.Errorf("load parent session %s: %w", id, err)
		}
		if !ok {
			return false, nil
		}
		if rec.Kind == domain.KindSubagent && rec.ParentSessionID != "" {
			id = rec.ParentSessionID
			continue
		}
		if rec.Kind != domain.KindOrchestrator {
			return false, nil
		}
		mode, err := m.readOrchestratorMode(ctx)
		return mode == domain.OrchestratorModeV2, err
	}
	return false, nil
}

// clampToParent keeps a session started from another session no looser than it. Empty leaves the usual default.
func (m *Manager) clampToParent(ctx context.Context, cfg ports.SpawnConfig, harness domain.AgentHarness, project domain.ProjectConfig, appPermissions domain.PermissionMode, capAtAuto bool) (domain.PermissionMode, error) {
	requested := cfg.AgentConfig.Permissions
	parent, found, err := m.store.GetSession(ctx, cfg.ParentSessionID)
	if err != nil || !found {
		return requested, err
	}
	settings, err := m.parentSettings(ctx, parent)
	if err != nil {
		return "", err
	}
	ceiling := m.childPermissionCeiling(settings.ApprovalMode, harness, project)
	if capAtAuto && permissionRank(ceiling) > permissionRank(ports.PermissionModeAuto) {
		ceiling = ports.PermissionModeAuto
	}
	NoteSpawnPermissions(ctx, requested, ceiling)
	usual := EffectiveSpawnAgentConfig(ports.SpawnConfig{Harness: harness, Kind: cfg.Kind, AgentConfig: ports.AgentConfig{
		Permissions: appPermissions,
	}}, project).Permissions
	mode, err := clampPermission(harness, requested, usual, ceiling, nil)
	if err != nil || mode == usual {
		return requested, err
	}
	return mode, nil
}

// childPermissionCeiling is the stricter of the parent's mode and the project's own setting.
func (m *Manager) childPermissionCeiling(parent domain.PermissionMode, harness domain.AgentHarness, project domain.ProjectConfig) domain.PermissionMode {
	setting := project.AgentConfig.Permissions
	if role := roleOverride(domain.KindWorker, project).AgentConfig.Permissions; role != "" {
		setting = role
	}
	if setting = domain.PortablePermissionMode(harness, setting); setting != "" && permissionRank(setting) < permissionRank(parent) {
		return setting
	}
	return parent
}

func permissionRank(mode domain.PermissionMode) int {
	return slices.Index(ports.PermissionModesStrictestFirst, mode)
}

func (m *Manager) chatPermissionModes(ctx context.Context, harness domain.AgentHarness) []domain.PermissionMode {
	lister, ok := m.chat.(chatPermissionModeLister)
	if !ok {
		return nil
	}
	modes, err := lister.PermissionModes(ctx, harness)
	if err != nil {
		return nil
	}
	if harness == domain.HarnessCodex {
		return append([]domain.PermissionMode{ports.PermissionModeAsk}, modes...)
	}
	return modes
}

func permissionRefusal(harness domain.AgentHarness, requested, ceiling domain.PermissionMode) error {
	limit := string(ceiling)
	if ceiling == ports.PermissionModeDefault {
		limit = "asking before it acts"
	}
	if harness == domain.HarnessUnreal {
		return errors.Errorf("%w: %s runs only with permissions bypassed, and the limit here is %s", ErrSpawnPermissionExceedsPolicy, harness, limit)
	}
	what := string(requested)
	if domain.PortablePermissionMode(harness, requested) != requested {
		what = fmt.Sprintf("%s, which is full access for %s,", requested, harness)
	}
	return errors.Errorf("%w: requested %s but the limit here is %s; leave the permission out to start within the limit", ErrSpawnPermissionExceedsPolicy, what, limit)
}

// clampPermission picks a child's mode: the one requested, else preferred, else the loosest supported, never looser than ceiling.
func clampPermission(harness domain.AgentHarness, requested, preferred, ceiling domain.PermissionMode, supported []domain.PermissionMode) (domain.PermissionMode, error) {
	within := func(mode domain.PermissionMode) bool {
		return permissionRank(domain.PortablePermissionMode(harness, mode)) <= permissionRank(ceiling)
	}
	if requested != "" {
		if !within(requested) {
			return "", permissionRefusal(harness, requested, ceiling)
		}
		return requested, nil
	}
	preferred = domain.AgentPermissionMode(harness, preferred)
	if len(supported) == 0 {
		supported = ports.PermissionModesStrictestFirst
		if harness == domain.HarnessCodex {
			supported = append([]domain.PermissionMode{ports.PermissionModeAsk}, supported...)
		}
	}
	if preferred != "" && within(preferred) {
		return preferred, nil
	}
	for i := len(supported) - 1; i >= 0; i-- {
		if within(supported[i]) {
			return supported[i], nil
		}
	}
	return "", errors.Errorf("%w: %s has no permission mode as strict as %q", ErrSpawnPermissionExceedsPolicy, harness, ceiling)
}

func (m *Manager) subagentSystemPrompt(ctx context.Context, project domain.ProjectRecord, projectID domain.ProjectID, id domain.SessionID, role string) (string, error) {
	words := func(text string, _ ...string) string { return text }
	if projectID != "" && m.orchestratorMode(ctx) == domain.OrchestratorModeV2 {
		words = v2Wording
	}
	linkRule := orchestratorv2.SessionLinkRule(string(domain.StandaloneLinkProject))
	if projectID != "" {
		linkRule = words(orchestratorv2.SessionLinkRule("{project-id}"))
	}
	sections := []string{role, linkRule, "## Git\n\n" + worktreeRule}
	rules, err := buildProjectRules(projectRulesConfig{
		ProjectPath: project.Path, Rules: project.Config.AgentRules,
		RulesFile: project.Config.AgentRulesFile, RulesFileField: "agentRulesFile",
	})
	if err != nil {
		return "", err
	}
	if rules = strings.TrimSpace(rules); rules != "" {
		sections = append(sections, words("## Project Rules")+"\n"+rules)
	}
	if projectID != "" {
		workspace, repoNames, err := m.workspaceProjectPrompt(ctx, domain.KindWorker, project)
		if err != nil {
			return "", err
		}
		sections = append(sections, words(workspace, repoNames...))
	}
	sections = append(sections, m.skillIndexPrompt(ctx, id, true), timeZonePrompt(userTimeZone(ctx, m.dataDir)))
	sections = slices.DeleteFunc(sections, func(section string) bool { return strings.TrimSpace(section) == "" })
	return strings.Join(sections, "\n\n"), nil
}
