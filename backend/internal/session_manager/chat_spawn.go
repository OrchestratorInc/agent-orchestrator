package sessionmanager

import (
	"context"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

// The chat-mode controller launch.
//
// It is deliberately a separate path rather than conditionals threaded through
// the terminal launch: a chat session starts no agent process inside a runtime,
// has no pane to write into, and has no prompt-delivery strategy. Sharing that
// code would mean every step asking which kind of session it is in.
//
// What the two modes DO share is everything above this point — project
// resolution, prompts, the seed row, the worktree, provisioning, attachments —
// which is why the branch sits where it does and not higher.

// ChatLauncher starts the structured controller for a chat session. Implemented
// by the chat service; nil in a build without chat support.
type ChatLauncher interface {
	// SupportsChat reports whether a harness has a Chat driver at all, without
	// probing the local install. Use it to decide whether Chat is even offerable.
	SupportsChat(harness domain.AgentHarness) bool
	// PreflightChat reports whether a harness can start in chat mode right now.
	// Called before any durable state exists so an unsupported request costs
	// nothing.
	PreflightChat(ctx context.Context, harness domain.AgentHarness, permissions ports.PermissionMode) error
	// StartChat launches the controller and returns the provider conversation
	// handle to persist for resume. Implementations must call ControllerReady
	// after the provider and generation exist but before consuming live events.
	StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error)
	// StartChatTurn delivers the initial prompt as a normal turn. There is no
	// paste-and-Enter equivalent in chat mode: the provider either accepts the
	// turn or reports why.
	StartChatTurn(ctx context.Context, id domain.SessionID, text string, sender ports.PromptSender) (string, error)
	// RelaySessionChatTurn preserves delivery identity, authorship, and acceptance
	// time. A durable clientMessageID makes queued retries idempotent.
	RelaySessionChatTurn(ctx context.Context, id domain.SessionID, text, clientMessageID string, options ports.MessageDeliveryOptions) (string, error)
	// HasLiveChatController reports whether the daemon still owns a controller
	// for the session. Resume uses this to distinguish a stale durable activity
	// state left by an older daemon from a genuinely live controller.
	HasLiveChatController(id domain.SessionID) bool
	// StopChat releases a session's controller.
	StopChat(ctx context.Context, id domain.SessionID) error
	// QueueChatPrompt records the opening prompt as a queued turn instead of
	// sending it. An asynchronous spawn has no controller yet; DrainChatQueue
	// delivers this turn, and anything the user typed after it, in order.
	QueueChatPrompt(ctx context.Context, id domain.SessionID, text string, sender ports.PromptSender) (string, error)
	// DrainChatQueue dispatches what accumulated while the session had no
	// controller.
	DrainChatQueue(ctx context.Context, id domain.SessionID) error
}

type chatEnvironmentPreflighter interface {
	PreflightChatWithEnv(context.Context, domain.AgentHarness, ports.PermissionMode, map[string]string) error
}

func (m *Manager) preflightChat(ctx context.Context, harness domain.AgentHarness, permissions ports.PermissionMode, env map[string]string) error {
	if preflighter, ok := m.chat.(chatEnvironmentPreflighter); ok {
		return preflighter.PreflightChatWithEnv(ctx, harness, permissions, env)
	}
	return m.chat.PreflightChat(ctx, harness, permissions)
}

type chatBackgroundTaskRunner interface {
	RunBackgroundTask(context.Context, domain.AgentHarness, ports.ChatStartConfig, string, ...ports.ChatContent) (string, error)
}

// ChatStart is what the launcher needs. It mirrors the terminal path's
// LaunchConfig in spirit: everything resolved, nothing left to look up.
type ChatStart = ports.ChatControllerStart

// ChatStarted is the durable result of a launch.
type ChatStarted = ports.ChatControllerStarted

// RunBackgroundTask executes one short-lived model call with id's harness and
// the currently active authenticated account. It creates no AO session or terminal.
func (m *Manager) RunBackgroundTask(
	ctx context.Context,
	id domain.SessionID,
	systemPrompt, prompt string,
) (string, error) {
	return m.RunBackgroundTaskWithAttachments(ctx, id, systemPrompt, prompt, nil)
}

// RunBackgroundTaskWithAttachments is RunBackgroundTask with spawn attachments
// forwarded as capability-gated image content blocks.
func (m *Manager) RunBackgroundTaskWithAttachments(
	ctx context.Context,
	id domain.SessionID,
	systemPrompt, prompt string,
	attachments []ports.SpawnAttachment,
) (string, error) {
	runner, ok := m.chat.(chatBackgroundTaskRunner)
	if !ok {
		return "", ports.ErrChatUnsupported
	}
	return m.runBackgroundTask(ctx, id, systemPrompt, prompt, attachments, runner.RunBackgroundTask)
}

func (m *Manager) runBackgroundTask(ctx context.Context, id domain.SessionID, systemPrompt, prompt string, attachments []ports.SpawnAttachment, run func(context.Context, domain.AgentHarness, ports.ChatStartConfig, string, ...ports.ChatContent) (string, error)) (string, error) {
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return "", err
	}
	if rec.IsTerminated {
		return "", errors.Errorf("session %s is terminated", id)
	}
	content := m.taskNamingAttachments(ctx, id, attachments)
	if strings.TrimSpace(prompt) == "" && len(content) == 0 {
		return "", errors.New("background task prompt is empty")
	}
	// Existing background titles and suggestions use the provider's default effort.
	rec.Metadata.Effort = ""
	return m.runRecordBackgroundTask(ctx, rec, systemPrompt, prompt, content, run)
}

// BackgroundTaskRoot holds only disposable workspaces, including private agent profiles.
func BackgroundTaskRoot(dataDir string) string {
	return filepath.Join(dataDir, "background-tasks")
}

func (m *Manager) runRecordBackgroundTask(ctx context.Context, rec domain.SessionRecord, systemPrompt, prompt string, content []ports.ChatContent, run func(context.Context, domain.AgentHarness, ports.ChatStartConfig, string, ...ports.ChatContent) (string, error)) (_ string, err error) {
	releaseHarness, err := m.beginHarnessUse(rec.Harness)
	if err != nil {
		return "", err
	}
	defer releaseHarness()
	releaseCodex, err := m.acquireCodexControllerAdmission(ctx, rec.Harness)
	if err != nil {
		return "", err
	}
	defer releaseCodex()

	root := BackgroundTaskRoot(m.dataDir)
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", errors.Errorf("create background task root: %w", err)
	}
	workspace, err := os.MkdirTemp(root, "title-")
	if err != nil {
		return "", errors.Errorf("create background task workspace: %w", err)
	}
	defer func() {
		if removeErr := os.RemoveAll(workspace); removeErr != nil {
			err = errors.Join(err, errors.Errorf("remove background task workspace: %w", removeErr))
		}
	}()

	config := ports.AgentConfig{
		Model: rec.Metadata.Model, Effort: rec.Metadata.Effort, Permissions: backgroundTaskPermissions(rec.Harness),
	}
	env, err := m.runtimeEnvForHarness(rec.ID, rec.ProjectID, rec.IssueID, nil, rec.Harness)
	if err != nil {
		return "", err
	}
	if m.agents != nil {
		if agent, found := m.agents.Agent(rec.Harness); found {
			m.augmentAgentRuntimeEnv(agent, env)
		}
	}
	// This provider call is not the worker session. Suppress session-scoped hooks
	// so its prompt and response cannot be projected into the worker's history.
	deleteProtectedEnv(env, EnvSessionID, envKeysCaseInsensitive)
	pinRuntimePermissionEnv(env, config.Permissions)

	out, err := run(ctx, rec.Harness, ports.ChatStartConfig{
		DataDir:       m.dataDir,
		WorkspacePath: workspace,
		Env:           env,
		Model:         config.Model,
		Effort:        config.Effort,
		Permissions:   config.Permissions,
		SystemPrompt:  systemPrompt,
	}, prompt, content...)
	if m.backgroundTaskUsage != nil {
		if usageErr := m.backgroundTaskUsage.RecordBackgroundTask(
			context.WithoutCancel(ctx), rec.ID, rec.Harness, workspace,
		); usageErr != nil {
			m.logger.Warn("background task usage not recorded", "sessionID", rec.ID, "error", usageErr)
		}
	}
	return out, err
}

func backgroundTaskPermissions(harness domain.AgentHarness) ports.PermissionMode {
	// Kimi and Grok ACP do not support accept-edits. Background tasks require
	// disabled tools; each binding must enforce that restriction or reject it.
	if harness == domain.HarnessKimi || harness == domain.HarnessGrok {
		return ports.PermissionModeDefault
	}
	return ports.PermissionModeAcceptEdits
}

// ChatControllerCommit carries the post-commit conversation state back to Chat
// Service without making it read again after durable ownership has changed.
type ChatControllerCommit = ports.ChatControllerCommit

// chatProviderOwnershipStore supplies the durable handoff and history
// facts. Embedders without these reads retain strict ordinary-resume behavior.
type chatProviderOwnershipStore interface {
	GetLatestSessionInterfaceTransition(context.Context, domain.SessionID) (domain.SessionInterfaceTransition, bool, error)
	ConversationForSession(context.Context, domain.SessionID) (domain.ConversationRecord, error)
	ConversationBranch(context.Context, string, string) (domain.ConversationBranch, error)
}

func interfaceTransitionProviderBoundaryID(transitionID string) string {
	return transitionID + ":provider"
}

func (m *Manager) bindSpawnLogin(ctx context.Context, rec domain.SessionRecord, cfg ports.SpawnConfig, project domain.ProjectRecord, accountMatched bool, prep *taskPreparation) error {
	if !accountMatched {
		if m.agentAccounts != nil {
			if err := m.agentAccounts.BindSession(ctx, rec.ID, cfg.Harness, cfg.AgentAccountID); err != nil {
				return err
			}
		} else if cfg.AgentAccountID != "" {
			return ports.ErrAgentAccountUnknown
		}
	}
	rec.Harness, rec.IssueID = cfg.Harness, cfg.IssueID
	rec.Metadata.ModelLoginRevision = cfg.ModelLoginRevision
	return m.checkOpeningLogin(ctx, rec, project, openingWorkspace(project, prep))
}

func openingWorkspace(project domain.ProjectRecord, prep *taskPreparation) string {
	if prep != nil {
		select {
		case <-prep.done:
			if prep.workspace.Path != "" {
				return prep.workspace.Path
			}
		default:
		}
	}
	return project.Path
}

func (m *Manager) checkOpeningLogin(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord, dir string) error {
	if rec.Harness != domain.HarnessClaudeCode || rec.Metadata.ModelLoginRevision == "" {
		return nil
	}
	env, err := m.claudeLoginEnv(ctx, rec, project)
	if err != nil {
		return err
	}
	return checkModelLogin(ctx, rec.Harness, rec.Metadata.ModelLoginRevision, dir, env)
}

// Resolve the effective login without rotating the controller's launch credentials.
// A partial account lookup must never be treated as the computer's login.
func (m *Manager) claudeLoginEnv(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord) (map[string]string, error) {
	rec.Harness = domain.HarnessClaudeCode
	env, err := m.runtimeEnvOnAccount(rec, project.Config.Env, m.accountOverride(rec.ID))
	if err != nil {
		return nil, errors.Join(ports.ErrModelLoginChanged, err)
	}
	if agent, ok := m.agents.Agent(rec.Harness); ok {
		m.augmentAgentRuntimeEnv(agent, env)
	}
	m.applyImportedConfigEnv(ctx, rec, env)
	return env, nil
}

func (m *Manager) currentClaudeEnv(rec domain.SessionRecord) func(context.Context) (map[string]string, error) {
	return func(ctx context.Context) (map[string]string, error) {
		project, err := m.loadSessionProject(ctx, rec)
		if err != nil {
			return nil, err
		}
		return m.claudeLoginEnv(ctx, rec, project)
	}
}

func (m *Manager) checkTerminalLogin(ctx context.Context, rec domain.SessionRecord, expected, dir string, launch map[string]string) error {
	if rec.Harness != domain.HarnessClaudeCode {
		return nil
	}
	current, err := m.currentClaudeEnv(rec)(ctx)
	if err != nil {
		return err
	}
	if agentcreds.ClaudeLoginRevision(ctx, dir, launch) != expected || agentcreds.ClaudeLoginRevision(ctx, dir, current) != expected {
		return ports.ErrModelLoginChanged
	}
	return nil
}

// A transfer carries a model name, never the source computer's login.
// Resolve a concrete pick against the destination before creating the session.
func (m *Manager) movedClaudeLogin(ctx context.Context, cfg ports.SpawnConfig, project domain.ProjectRecord) (string, error) {
	model := strings.TrimSpace(cfg.AgentConfig.Model)
	spec, _ := harnessendpoint.Lookup(string(cfg.Harness))
	if slices.Contains(spec.ReservedModelIDs, strings.ToLower(model)) {
		return "", nil
	}
	env, err := m.chatPreflightEnv(cfg, project.Config.Env)
	if err != nil {
		return "", err
	}
	if slices.Contains(spec.ModelList(env), model) || env["ANTHROPIC_CUSTOM_MODEL_OPTION"] == model {
		return "", nil
	}
	if m.modelCatalog == nil {
		return "", ports.ErrModelLoginChanged
	}
	catalog, err := m.modelCatalog.Models(ctx, string(cfg.Harness), string(cfg.ProjectID), false)
	if err != nil || catalog.ModelLoginRevision == "" || !slices.ContainsFunc(catalog.Models, func(item ports.AgentModelInfo) bool { return item.ID == model }) {
		return "", ports.ErrModelLoginChanged
	}
	return catalog.ModelLoginRevision, nil
}

func checkModelLogin(ctx context.Context, harness domain.AgentHarness, revision, dir string, env map[string]string) error {
	if harness == domain.HarnessClaudeCode && revision != "" && agentcreds.ClaudeLoginRevision(ctx, dir, env) != revision {
		return ports.ErrModelLoginChanged
	}
	return nil
}

// chatSpawn bundles the shared state the chat launch needs from Spawn, so the
// signature does not grow to a dozen positional arguments.
type chatSpawn struct {
	cfg              ports.SpawnConfig
	project          domain.ProjectRecord
	projectKind      domain.ProjectKind
	record           domain.SessionRecord
	workspace        ports.WorkspaceInfo
	workspaceProject *ports.WorkspaceProjectInfo
	prompt           string
	systemPrompt     string
	systemPromptFile string
	// promptQueued means the opening prompt is already a durable queued turn
	// (asynchronous spawn). The controller drains it; sending it again here
	// would deliver the user's brief twice.
	promptQueued bool
	// keepWorkspace leaves the worktree of a failed start in place: a prepared
	// task's agent starts again on send.
	keepWorkspace bool
}

// launchChatController starts the provider controller for a chat session and
// marks it spawned.
//
// Rollback mirrors the terminal path's: a failure before the controller exists
// tears the workspace down, and a failure after it exists closes the controller
// first so no app-server process is left behind holding the worktree.
func (m *Manager) launchChatController(ctx context.Context, in chatSpawn) (domain.SessionRecord, error) {
	id := in.record.ID
	promptKey := m.builtPromptKey(id)
	rollbackWorkspace := func() {
		if !in.keepWorkspace {
			m.rollbackSeedSpawnWorkspace(ctx, in.record, in.workspace, in.workspaceProject, false, in.promptQueued)
		}
	}
	releaseCodexAdmission, err := m.acquireCodexControllerAdmission(ctx, in.cfg.Harness)
	if err != nil {
		rollbackWorkspace()
		return domain.SessionRecord{}, wrapSpawnStage(id, ErrChatController, err)
	}
	defer releaseCodexAdmission()
	agentConfig := in.cfg.AgentConfig
	if !in.cfg.AgentConfigResolved {
		agentConfig = applySpawnAgentConfig(effectiveAgentConfig(in.cfg.Harness, in.cfg.Kind, in.project.Config), in.cfg.AgentConfig)
	}

	var diffBaseSHA, diffBaseRef string
	if in.projectKind == domain.ProjectKindSingleRepo {
		diffBaseSHA, diffBaseRef = resolveSpawnDiffBase(
			ctx, in.workspace.Path, in.workspace.BaseRef)
	}
	// Chat Service retains this unprivileged base environment. The bearer is
	// minted inside its per-session launch gate and is never cached for reuse.
	env, err := m.runtimeEnvForHarness(id, in.record.ProjectID, in.record.IssueID, in.project.Config.Env, in.record.Harness)
	if err != nil {
		rollbackWorkspace()
		return domain.SessionRecord{}, wrapSpawnStage(id, ErrChatController, err)
	}
	if agent, ok := m.agents.Agent(in.cfg.Harness); ok {
		m.augmentAgentRuntimeEnv(agent, env)
		// Chat launches go through the same workspace preparation as terminal
		// launches: without the adapter's hooks (e.g. Command Code's
		// SessionStart hook, which injects the standing instructions from the
		// prompt file) a fresh chat session would start with no AO role or
		// coordination context.
		if err := m.prepareWorkspace(ctx, agent, id, in.workspace.Path, in.systemPrompt, in.systemPromptFile, agentConfig, env, workspaceRestoreContext{}, !in.record.BorrowsWorkspace()); err != nil {
			m.rollbackSeedSpawnWorkspace(ctx, in.record, in.workspace, in.workspaceProject, false, in.promptQueued)
			return domain.SessionRecord{}, wrapSpawnStage(id, ErrSpawnPrepare, err)
		}
	}

	providerConversationID, forkHandoffNote := "", ""
	if fork := in.cfg.Fork; fork != nil && fork.Handoff != nil && fork.PrepareChat == nil {
		// The agent can't copy its own conversation: the fork's fresh agent
		// starts with AO's copy, as text.
		forkHandoffNote, err = fork.Handoff(ctx, ports.ForkTarget{SessionID: id, DataDir: m.dataDir, WorkspacePath: in.workspace.Path, Env: env})
		if err != nil {
			rollbackWorkspace()
			return domain.SessionRecord{}, wrapSpawnStage(id, ErrChatController, errors.Errorf("fork: copy conversation: %w", err))
		}
	}
	if fork := in.cfg.Fork; fork != nil && fork.PrepareChat != nil {
		providerConversationID, err = fork.PrepareChat(ctx, ports.ForkTarget{
			SessionID: id, DataDir: m.dataDir, WorkspacePath: in.workspace.Path, Env: env,
		})
		if err != nil {
			rollbackWorkspace()
			return domain.SessionRecord{}, wrapSpawnStage(id, ErrChatController, errors.Errorf("fork conversation: %w", err))
		}
	}

	var (
		controllerCommitted bool
		completionErr       error
	)
	if err := checkModelLogin(ctx, in.cfg.Harness, in.cfg.ModelLoginRevision, in.workspace.Path, env); err != nil {
		rollbackWorkspace()
		return domain.SessionRecord{}, err
	}
	routeTracker := newChatRouteEnvTracker(ctx, in.cfg.Harness, in.workspace.Path, env)
	_, err = m.chat.StartChat(ctx, ChatStart{
		CurrentClaudeEnv:        m.currentClaudeEnv(in.record),
		ModelLoginRevision:      in.cfg.ModelLoginRevision,
		SessionID:               id,
		ProviderConversationID:  providerConversationID,
		ProjectID:               in.cfg.ProjectID,
		Kind:                    in.cfg.Kind,
		Harness:                 in.cfg.Harness,
		CreatedBy:               in.cfg.CreatedBy,
		DataDir:                 m.dataDir,
		WorkspacePath:           in.workspace.Path,
		Env:                     env,
		Model:                   agentConfig.Model,
		Effort:                  agentConfig.Effort,
		Permissions:             agentConfig.Permissions,
		SystemPrompt:            in.systemPrompt,
		ForkHandoffNote:         forkHandoffNote,
		ForkFirstStart:          in.cfg.Fork != nil && in.cfg.Fork.PrepareChat != nil,
		FastMode:                in.cfg.FastMode,
		AutoCompactWindow:       in.cfg.AutoCompactWindow,
		AdditionalDirectories:   workspaceProjectDirectories(in.workspace.Path, in.workspaceProject),
		MCPServers:              m.sessionMCPServers(ctx, in.cfg.Harness, in.cfg.Kind, in.cfg.ProjectID, in.workspace.Path, env),
		ExpectedControllerOwner: in.record.ControllerOwner(),
		PrepareControllerEnv: func(launchCtx context.Context, expected domain.SessionControllerOwner) (map[string]string, error) {
			prepared, launchEnv, prepareErr := m.prepareChatControllerEnv(
				launchCtx, in.record, in.project.Config.Env, expected,
			)
			if prepareErr != nil {
				return nil, errors.Errorf("%w: %w", ErrSpawnBrowser, prepareErr)
			}
			if agent, ok := m.agents.Agent(in.cfg.Harness); ok {
				m.augmentAgentRuntimeEnv(agent, launchEnv)
			}
			if err := checkModelLogin(launchCtx, in.cfg.Harness, in.cfg.ModelLoginRevision, in.workspace.Path, launchEnv); err != nil {
				return nil, err
			}
			routeTracker.update(launchCtx, in.cfg.Harness, launchEnv)
			in.record = prepared
			return launchEnv, nil
		},
		ControllerReady: func(started ChatStarted) (ChatControllerCommit, error) {
			metadata := domain.SessionMetadata{
				ModelLoginRevision: in.cfg.ModelLoginRevision,
				Permissions:        in.record.Metadata.Permissions,
				Branch:             in.workspace.Branch,
				WorkspacePath:      in.workspace.Path,
				WorkspaceRepoPath:  in.workspace.RepoPath,
				Prompt:             in.prompt,
				DiffBaseSHA:        diffBaseSHA,
				DiffBaseRef:        diffBaseRef,
				ArtifactDir:        in.record.Metadata.ArtifactDir,
				// No RuntimeHandleID or RuntimeLaunchID: a chat session has no
				// agent pane. Leaving them empty keeps the reaper from probing for
				// a terminal that was never created.
				ProviderConversationID:    started.ProviderConversationID,
				ControllerGeneration:      started.ControllerGeneration,
				BrowserCapabilityVerifier: in.record.Metadata.BrowserCapabilityVerifier,
				Model:                     agentConfig.Model,
				Effort:                    agentConfig.Effort,
			}
			if in.cfg.Harness == domain.HarnessAgy && started.Conversation.ID != "" {
				if started.Conversation.Settings.Model != "" {
					metadata.Model = started.Conversation.Settings.Model
				}
				metadata.Effort = started.Conversation.Settings.ReasoningEffort
			}
			committedConversation, commitErr := m.markChatControllerSpawned(
				ctx, id, metadata, started.Conversation, started.ProviderBoundary,
				started.CommitProviderHistory, nil, started.LiveReconnect,
			)
			completionErr = commitErr
			controllerCommitted = completionErr == nil
			if commitErr == nil {
				m.recordPromptLaunch(ctx, id, started.ControllerGeneration, promptKey, started.LiveReconnect)
			}
			if commitErr == nil && !started.LiveReconnect {
				m.recordChatUsageRoute(id, in.cfg.Harness, started.ProviderConversationID, started.ControllerGeneration, routeTracker.current())
			}
			return ChatControllerCommit{
				Conversation: committedConversation,
				ControllerOwner: chatControllerOwner(
					in.record, in.cfg.Harness, started.ProviderConversationID, started.ControllerGeneration,
				),
			}, completionErr
		},
	})
	if err != nil {
		if completionErr != nil || controllerCommitted {
			m.stopChatAfterSpawnFailure(ctx, id)
			workspaceDestroyed := !in.keepWorkspace && m.rollbackPreparedSpawnWorkspaceAfterFailure(ctx, in.record, in.workspace, in.workspaceProject, true)
			if in.promptQueued {
				if workspaceDestroyed {
					m.clearProvisionedWorkspace(ctx, id, in.workspace.Path)
				}
			} else {
				m.markSpawnFailedTerminatedAfterFailure(ctx, id, false)
			}
			if completionErr != nil {
				return domain.SessionRecord{}, wrapSpawnStage(id, ErrSpawnCommit, completionErr)
			}
			return domain.SessionRecord{}, wrapSpawnStage(id, ErrChatController, agentlaunch.RedactError(err, in.project.Config.Env))
		}
		// No controller exists, so nothing provider-side needs closing. The
		// runtime was never touched, hence runtimeDestroyed=false.
		if providerConversationID != "" {
			m.discardForkConversation(ctx, in.cfg.Harness, providerConversationID, in.workspace.Path, env)
		}
		rollbackWorkspace()
		return domain.SessionRecord{}, wrapSpawnStage(id, ErrChatController, agentlaunch.RedactError(err, in.project.Config.Env))
	}

	if fork := in.cfg.Fork; fork != nil && providerConversationID != "" {
		// The history was imported from the agent's copy, so its artifact
		// links still name the original.
		m.pointForkLinksAtFork(ctx, in.cfg.ProjectID, fork.SourceSessionID, id)
	}

	// The initial prompt is a normal turn through the controller. There is no
	// paste-and-Enter equivalent here, and no "deliver after start" variant: the
	// provider either accepts the turn or reports why.
	if in.prompt != "" && !in.promptQueued {
		err := m.checkOpeningLogin(ctx, in.record, in.project, in.workspace.Path)
		if err == nil {
			_, err = m.chat.StartChatTurn(ctx, id, in.prompt, openingPromptSender(in.cfg, in.record))
		}
		if err != nil {
			m.stopChatAfterSpawnFailure(ctx, id)
			m.rollbackPreparedSpawnWorkspaceAfterFailure(ctx, in.record, in.workspace, in.workspaceProject, true)
			m.markSpawnFailedTerminatedAfterFailure(ctx, id, false)
			return domain.SessionRecord{}, wrapSpawnStage(id, ErrSpawnDeliverPrompt, agentlaunch.RedactError(err, in.project.Config.Env))
		}
	}

	return m.getRecord(ctx, id)
}

// openingPromptSender is who wrote a spawn's opening prompt: its automation or the
// parent that started it, unless the prompt continues a moved or forked conversation.
func openingPromptSender(cfg ports.SpawnConfig, rec domain.SessionRecord) ports.PromptSender {
	if cfg.Transfer != nil || cfg.MovedHere || cfg.Fork != nil {
		return ports.PromptSender{}
	}
	sender := automationPromptSender(cfg)
	sender.Content = ports.AttachmentImages(cfg.Attachments)
	sender.SessionID = rec.ParentSessionID
	return sender
}

// queuedOpeningPromptSender is who wrote an asynchronous spawn's opening prompt:
// its automation, or the session whose agent ran `ao spawn`.
func queuedOpeningPromptSender(cfg ports.SpawnConfig) ports.PromptSender {
	sender := automationPromptSender(cfg)
	sender.Content = ports.AttachmentImages(cfg.Attachments)
	if cfg.SenderSessionID != "" && cfg.Transfer == nil && !cfg.MovedHere && cfg.Fork == nil {
		sender.SessionID, sender.UserTask = cfg.SenderSessionID, true
	}
	return sender
}

func automationPromptSender(cfg ports.SpawnConfig) ports.PromptSender {
	if cfg.AutomationRunID == nil {
		return ports.PromptSender{}
	}
	return ports.PromptSender{AutomationRunID: *cfg.AutomationRunID, AutomationName: cfg.DisplayName}
}

// SetAOMCP configures the loopback Streamable HTTP MCP endpoint for the built-in "ao" tool server.
func (m *Manager) SetAOMCP(server func(sessionID, computerUseTarget string) (ports.ChatMCPServerConfig, bool)) {
	m.aoMCPMu.Lock()
	defer m.aoMCPMu.Unlock()
	m.aoMCP = server
}

func (m *Manager) aoMCPServer(sessionID, computerUseTarget string) (ports.ChatMCPServerConfig, bool) {
	m.aoMCPMu.Lock()
	server := m.aoMCP
	m.aoMCPMu.Unlock()
	if server == nil || sessionID == "" {
		return ports.ChatMCPServerConfig{}, false
	}
	return server(sessionID, computerUseTarget)
}

func supportsHTTPMCP(harness domain.AgentHarness) bool {
	return harness == domain.HarnessClaudeCode || harness == domain.HarnessCodex
}

// aoMCPServers is the tool server every chat session gets: `ao mcp` from the
// daemon's own binary, which gives the agent the html_preview and html_render
// tools, and the computer-use tools while "Let agents use this computer" is
// on, read like the system prompt when the chat starts or restores. Chat
// Service keeps it for every later start and resume of the session (edit,
// rollback, fork). Its env holds only what the CLI needs to reach this daemon
// for this session, never a credential such as AO_BROWSER_CAPABILITY.
func (m *Manager) aoMCPServers(ctx context.Context, harness domain.AgentHarness, kind domain.SessionKind, env map[string]string) []ports.ChatMCPServerConfig {
	delete(env, envComputerUseTarget)
	if m.computerUseEnabled(ctx) && env != nil {
		session := env[EnvSessionID]
		target, _ := m.takeComputerUseTarget(ctx, domain.SessionID(session))
		if target == "" {
			target = "local"
		}
		env[envComputerUseTarget] = target
		m.bindComputerUse(domain.SessionID(session), target)
	}
	if harness == domain.HarnessUnreal {
		// Its harness takes no tool servers; the agent uses `ao render`.
		return nil
	}
	executable, err := m.executable()
	if err != nil || !filepath.IsAbs(executable) {
		m.logger.Warn("chat session gets no ao tool server; the agent can still run ao render",
			"executable", executable, "error", err)
		return nil
	}
	// AO_DATA_DIR too: a harness may start the server with exactly this env, and
	// without it config.Load needs $HOME to find the data dir.
	serverEnv := make(map[string]string, 5)
	for _, key := range []string{EnvSessionID, EnvRunFile, EnvDataDir} {
		if value := env[key]; value != "" {
			serverEnv[key] = value
		}
	}
	if target := env[envComputerUseTarget]; target != "" {
		serverEnv[envComputerUse] = "1"
		serverEnv[envComputerUseTarget] = target
	}
	if scripts := m.browserScripts.Load(); scripts != nil && !scripts.enabled(ctx) {
		serverEnv[envBrowserScripts] = "0"
	}
	if m.backgroundCIEnabled(ctx) {
		serverEnv[envBackgroundCI] = "1"
	}
	if m.chatOnlyOrchestrator(ctx, kind) {
		serverEnv[envQuickReplies] = "1"
	}
	command, args := mcpServerCommand(executable)
	stdio := ports.ChatMCPServerConfig{
		Name: "ao", Type: "stdio", Command: command, Args: args, Env: serverEnv,
	}
	if supportsHTTPMCP(harness) {
		if httpCfg, ok := m.aoMCPServer(env[EnvSessionID], env[envComputerUseTarget]); ok {
			httpCfg.Relay = &stdio
			return []ports.ChatMCPServerConfig{httpCfg}
		}
	}
	return []ports.ChatMCPServerConfig{stdio}
}

// mcpServerCommand runs the ao-mcp executable next to ao when there is one: it
// serves the same tools without loading the CLI's commands, database, and
// services. Otherwise the server is `ao mcp`.
func mcpServerCommand(executable string) (string, []string) {
	name := filepath.Base(executable)
	if name == "ao" || name == "ao.exe" {
		helper := filepath.Join(filepath.Dir(executable), "ao-mcp"+filepath.Ext(name))
		if info, err := os.Stat(helper); err == nil && info.Mode().IsRegular() && (runtime.GOOS == "windows" || info.Mode().Perm()&0o111 != 0) {
			return helper, nil
		}
	}
	return executable, []string{"mcp"}
}

func (m *Manager) stopChatAfterSpawnFailure(ctx context.Context, id domain.SessionID) {
	cleanupCtx, cancel := spawnRollbackContext(ctx)
	defer cancel()
	m.stopChatBestEffort(cleanupCtx, id)
}

// stopChatBestEffort closes a controller during rollback. A failure here is
// logged rather than returned: the spawn is already failing, and the caller's
// error is the one worth surfacing.
func (m *Manager) stopChatBestEffort(ctx context.Context, id domain.SessionID) {
	if m.chat == nil {
		return
	}
	if err := m.chat.StopChat(ctx, id); err != nil {
		m.logger.Warn("spawn rollback: close chat controller", "sessionID", id, "error", err)
	}
}

// sendChat routes an outbound message into a chat session's conversation.
//
// It reports handled=false for anything that is not a live chat session, so the
// terminal path below it is reached unchanged — including for a session this
// build cannot serve, where the runtime guard's refusal is still the right answer.
//
// The refusals here mirror the terminal path's: a terminated session cannot
// receive a message, and one whose controller is gone cannot either. Busy is not
// a refusal — the controller queues a mid-turn message, which is strictly better
// than the terminal path's habit of dropping a nudge it cannot safely deliver.
func (m *Manager) sendChat(ctx context.Context, id domain.SessionID, message, clientMessageID string, options ports.MessageDeliveryOptions) (string, bool, error) {
	turnID, handled, _, err := m.sendChatState(ctx, id, message, clientMessageID, options)
	return turnID, handled, err
}

// chatRelayStateLauncher is a ChatLauncher that also reports the state its
// relay left the turn in. A launcher without it reports nothing, and the send
// is then only accepted.
type chatRelayStateLauncher interface {
	RelaySessionChatTurnState(ctx context.Context, id domain.SessionID, text, clientMessageID string, options ports.MessageDeliveryOptions) (string, domain.TurnState, error)
}

// sendChatState is sendChat that also reports what is known about delivery.
func (m *Manager) sendChatState(ctx context.Context, id domain.SessionID, message, clientMessageID string, options ports.MessageDeliveryOptions) (string, bool, ports.MessageDeliveryState, error) {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil {
		return "", false, "", errors.Errorf("send %s: session: %w", id, err)
	}
	if !ok || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return "", false, "", nil
	}
	if m.chat == nil {
		return "", true, "", errors.Errorf("send %s: %w: chat mode is not available in this build",
			id, ports.ErrChatUnsupported)
	}
	if rec.IsTerminated {
		return "", true, "", errors.Errorf("send %s: %w", id, ErrTerminated)
	}
	var turnID string
	var state domain.TurnState
	var relayErr error
	if launcher, ok := m.chat.(chatRelayStateLauncher); ok {
		turnID, state, relayErr = launcher.RelaySessionChatTurnState(ctx, id, message, clientMessageID, options)
	} else {
		turnID, relayErr = m.chat.RelaySessionChatTurn(ctx, id, message, clientMessageID, options)
	}
	if relayErr != nil {
		return "", true, "", errors.Errorf("send %s: %w", id, relayErr)
	}
	return turnID, true, chatDeliveryState(state), nil
}

// chatDeliveryState maps the state a relay left its turn in. A duplicate of an
// already recorded message carries no state, so it reports only acceptance.
func chatDeliveryState(state domain.TurnState) ports.MessageDeliveryState {
	switch state {
	case domain.TurnStateQueued:
		return ports.MessageDeliveryQueued
	case domain.TurnStateRunning:
		return ports.MessageDeliveryDispatched
	default:
		return ports.MessageDeliveryAccepted
	}
}

// SessionModeDefaults supplies the daemon-owned defaults for new sessions.
type SessionModeDefaults interface {
	DefaultSessionMode(ctx context.Context) domain.SessionMode
	DefaultPermissions(ctx context.Context, harness domain.AgentHarness) domain.PermissionMode
}

// defaultPermissions is the user's app-wide mode for harness, or "" when the
// project sets its own or the user chose none.
func (m *Manager) defaultPermissions(ctx context.Context, harness domain.AgentHarness, kind domain.SessionKind, project domain.ProjectConfig) domain.PermissionMode {
	if m.defaults == nil || effectiveAgentConfig(harness, kind, project).Permissions != "" {
		return ""
	}
	return m.defaults.DefaultPermissions(ctx, harness)
}

// resolveSessionMode applies startSessionMode with the daemon-owned default,
// read here, at spawn time, so changing the preference affects only sessions
// created afterwards. An existing session changes only through an explicit,
// capability-gated interface transition; it is never re-resolved from the
// default.
func (m *Manager) resolveSessionMode(ctx context.Context, kind domain.SessionKind, requested domain.SessionMode) domain.SessionMode {
	if m.chatOnlyOrchestrator(ctx, kind) {
		return domain.SessionModeChat
	}
	var defaultMode domain.SessionMode
	if m.defaults != nil {
		defaultMode = m.defaults.DefaultSessionMode(ctx)
	}
	return startSessionMode(kind, requested, defaultMode)
}

// chatOnlyOrchestrator reports a V2 orchestrator, which always runs in Chat: its wakes reach the user only
// through the replies its chat records, so a terminal one could never tell the user anything.
func (m *Manager) chatOnlyOrchestrator(ctx context.Context, kind domain.SessionKind) bool {
	return kind == domain.KindOrchestrator && m.orchestratorMode(ctx) == domain.OrchestratorModeV2
}

// startSessionMode is the precedence for a spawn's controller mode:
//
//  1. the mode the caller explicitly requested;
//  2. Chat for an orchestrator;
//  3. the daemon-owned default;
//  4. the compatibility default, TUI.
//
// Whether the harness can run the result is checked afterwards. The cloud
// control plane resolves a cloud session's interface with the same precedence
// (internal/domain.StartInterface in the private control plane); both are tested against
// contracts/session-start-interface.json so they cannot drift.
func startSessionMode(kind domain.SessionKind, requested, defaultMode domain.SessionMode) domain.SessionMode {
	if requested.Valid() {
		return requested
	}
	if kind == domain.KindOrchestrator {
		return domain.SessionModeChat
	}
	return domain.NormalizeSessionMode(defaultMode)
}

// resumeChatController reattaches a chat session to its provider conversation
// after a daemon restart.
//
// It resumes the stored conversation rather than starting a new one. A resume
// that fails is reported, not silently replaced with a fresh conversation:
// presenting unrelated history as continuous is worse than an error the user can
// act on, and it would strand the work the old conversation was holding.
func (m *Manager) resumeChatController(
	ctx context.Context,
	operation string,
	rec domain.SessionRecord,
	project domain.ProjectRecord,
	ws ports.WorkspaceInfo,
	requireNativeHistory bool,
	reconnectOnly bool,
	controllerGeneration string,
) (RestoreResult, error) {
	return m.resumeChatControllerWithWorkspace(
		ctx, operation, rec, project, ws, requireNativeHistory, reconnectOnly, false, controllerGeneration, domain.SessionInterfaceTransitionHistoryStrict,
	)
}

func (m *Manager) resumeChatControllerWithWorkspace(
	ctx context.Context,
	operation string,
	rec domain.SessionRecord,
	project domain.ProjectRecord,
	ws ports.WorkspaceInfo,
	requireNativeHistory bool,
	reconnectOnly bool,
	prepareRestoredWorkspace bool,
	controllerGeneration string,
	historyPolicy domain.SessionInterfaceTransitionHistoryPolicy,
) (RestoreResult, error) {
	if m.chat == nil {
		return RestoreResult{}, errors.Errorf("%s %s: %w: chat mode is not available in this build",
			operation, rec.ID, ports.ErrChatUnsupported)
	}
	if ports.InRemovedCloudSandbox(ws.Path) {
		return RestoreResult{}, errors.Errorf("%s %s: %w", operation, rec.ID, ports.ErrCloudSandboxRemoved)
	}
	if !reconnectOnly {
		moved, releaseMove, err := m.moveToOpenCode2(ctx, operation, rec, project, ws.Path)
		if err != nil {
			return RestoreResult{}, err
		}
		defer releaseMove()
		prepareRestoredWorkspace = prepareRestoredWorkspace || moved.Harness != rec.Harness
		rec = moved
	}
	// Recorded only once the controller is live: a failed resume keeps the account.
	commitComputerLogin, releaseComputerLogin := m.beginImportedComputerLogin(ctx, rec)
	defer releaseComputerLogin()
	releaseCodexAdmission, err := m.acquireCodexControllerAdmission(ctx, rec.Harness)
	if err != nil {
		return RestoreResult{}, relaunchFailed("controller admission", errors.Errorf("%s %s: %w", operation, rec.ID, err))
	}
	defer releaseCodexAdmission()

	// Recomputed rather than persisted, matching the terminal path: a restored
	// session keeps its standing instructions across the relaunch.
	systemPrompt, err := m.buildSystemPrompt(withPromptHarness(ctx, rec.Harness), rec.Kind, rec.ProjectID, rec.ID, rec.RequestedOutput, true)
	if err != nil {
		return RestoreResult{}, relaunchFailed("system prompt", errors.Errorf("%s %s: system prompt: %w", operation, rec.ID, err))
	}
	promptKey := m.builtPromptKey(rec.ID)
	agentConfig := restoredAgentConfig(rec, project.Config)
	agentConfig.Permissions = m.importedChatPermissions(ctx, rec, agentConfig.Permissions)
	folderOwner := rec
	if rec.BorrowsWorkspace() {
		folderOwner.ID = ws.SessionID
	}
	additionalDirectories, err := m.restoredWorkspaceProjectDirectories(ctx, folderOwner, project, ws.Path)
	if err != nil {
		return RestoreResult{}, relaunchFailed("workspace roots", errors.Errorf("%s %s: workspace roots: %w", operation, rec.ID, err))
	}
	var env map[string]string
	preparedImportEnv := requireNativeHistory && rec.NeedsImportResume()
	if preparedImportEnv {
		rec, env, err = m.prepareWorkerLaunchEnv(ctx, rec, project.Config.Env)
		if err != nil {
			return RestoreResult{}, relaunchFailed("browser capability", errors.Errorf("%s %s: browser capability: %w", operation, rec.ID, err))
		}
	} else {
		env, err = m.runtimeEnvForHarness(rec.ID, rec.ProjectID, rec.IssueID, project.Config.Env, rec.Harness)
		if err != nil {
			return RestoreResult{}, relaunchFailed("launch environment", errors.Errorf("%s %s: %w", operation, rec.ID, err))
		}
	}
	if agent, ok := m.agents.Agent(rec.Harness); ok {
		m.augmentAgentRuntimeEnv(agent, env)
	}
	m.applyImportedConfigEnv(ctx, rec, env)

	historyMode := ports.ChatHistoryImport
	var providerHandoff *domain.ChatProviderHandoff
	if requireNativeHistory {
		historyMode = ports.ChatHistoryRequired
		providerHandoff, err = m.prepareLiveChatProviderHandoff(ctx, rec)
	} else {
		providerHandoff, err = m.prepareRecoveredChatProviderHandoff(ctx, rec)
	}
	if err != nil {
		return RestoreResult{}, relaunchFailed("provider ownership", errors.Errorf("%s %s: recover provider ownership: %w", operation, rec.ID, err))
	}
	rec, launchPath, err := m.importLaunch(ctx, operation, rec, ws.Path, env, preparedImportEnv)
	if err != nil {
		return RestoreResult{}, err
	}
	if rec.NeedsImportResume() && !reconnectOnly {
		if rec.Metadata.Model == "" && roleOverride(rec.Kind, project.Config).Harness == rec.Harness {
			rec.Metadata.Model = effectiveAgentConfig(rec.Harness, rec.Kind, project.Config).Model
			agentConfig.Model = rec.Metadata.Model
		}
		// An imported chat runs in a folder the provider was never set up in:
		// install its workspace hooks and pre-launch config before the ACP
		// controller starts. Relocation can move the native home, so the config
		// env is applied again first.
		m.applyImportedConfigEnv(ctx, rec, env)
		if agent, ok := m.agents.Agent(rec.Harness); ok {
			if err := m.prepareWorkspace(ctx, agent, rec.ID, launchPath, systemPrompt, "", agentConfig, env, workspaceRestoreContext{}, !rec.BorrowsWorkspace()); err != nil {
				return RestoreResult{}, relaunchFailed("import workspace preparation", errors.Errorf("%s %s: %w", operation, rec.ID, err))
			}
		}
	}
	// An imported chat's workspace preparation above already shared the skills.
	if agent, ok := m.agents.Agent(rec.Harness); ok && !reconnectOnly && !rec.NeedsImportResume() {
		if prepareRestoredWorkspace {
			systemPromptFile := ""
			if m.dataDir != "" && strings.TrimSpace(systemPrompt) != "" {
				var promptErr error
				systemPromptFile, promptErr = m.prepareSystemPromptFile(rec.ID, rec.Harness, systemPrompt)
				if promptErr != nil {
					m.cleanupSystemPromptDir(rec.ID)
					return RestoreResult{}, relaunchFailed("system prompt file", errors.Errorf("%s %s: system prompt file: %w", operation, rec.ID, promptErr))
				}
			}
			restoreCtx := restoredWorkspaceContext(rec, false)
			if rec.Harness == domain.HarnessKimi {
				restoreCtx = workspaceRestoreContext{}
			}
			if err := m.prepareWorkspace(ctx, agent, rec.ID, launchPath, systemPrompt, systemPromptFile, agentConfig, env, restoreCtx, !rec.BorrowsWorkspace()); err != nil {
				return RestoreResult{}, relaunchFailed("workspace preparation", errors.Errorf("%s %s: %w", operation, rec.ID, err))
			}
			m.clearWorkspacePrepOwed(rec.ID)
		} else {
			m.syncSkills(ctx, agent, rec.ID, launchPath, env)
		}
	}
	freshIfMissing := !requireNativeHistory && !reconnectOnly && providerHandoff == nil && m.providerNeverPersisted(ctx, rec)
	var completionErr error
	if err := m.versionMoveStage(ctx, rec.ID, domain.VersionMoveStarting); err != nil {
		return RestoreResult{}, err
	}
	routeTracker := &chatRouteEnvTracker{workspace: launchPath}
	if !reconnectOnly {
		routeTracker.update(ctx, rec.Harness, env)
	}
	var revision string
	if rec.ProvisionState.IsProvisioning() {
		revision = rec.Metadata.ModelLoginRevision
	}
	_, err = m.chat.StartChat(ctx, ChatStart{
		ModelLoginRevision:      revision,
		CurrentClaudeEnv:        m.currentClaudeEnv(rec),
		ReconnectOnly:           reconnectOnly,
		SessionID:               rec.ID,
		ProjectID:               rec.ProjectID,
		Kind:                    rec.Kind,
		Harness:                 rec.Harness,
		DataDir:                 m.dataDir,
		WorkspacePath:           launchPath,
		Env:                     env,
		Model:                   agentConfig.Model,
		Effort:                  agentConfig.Effort,
		Permissions:             agentConfig.Permissions,
		SystemPrompt:            systemPrompt,
		AdditionalDirectories:   additionalDirectories,
		MCPServers:              m.sessionMCPServers(ctx, rec.Harness, rec.Kind, rec.ProjectID, launchPath, env),
		ExpectedControllerOwner: rec.ControllerOwner(),
		PrepareControllerEnv: func(launchCtx context.Context, expected domain.SessionControllerOwner) (map[string]string, error) {
			if preparedImportEnv {
				// The import preparer already saw this resolved environment. Only
				// bind its verifier to the gate's exact owner; do not issue again.
				prepared, prepareErr := m.persistBrowserCapabilityVerifier(launchCtx, rec, expected, rec.Metadata.BrowserCapabilityVerifier)
				if prepareErr != nil {
					return nil, prepareErr
				}
				rec = prepared
				routeTracker.update(launchCtx, rec.Harness, env)
				return maps.Clone(env), nil
			}
			prepared, launchEnv, prepareErr := m.prepareChatControllerEnv(
				launchCtx, rec, project.Config.Env, expected,
			)
			if prepareErr != nil {
				return nil, prepareErr
			}
			if agent, ok := m.agents.Agent(rec.Harness); ok {
				m.augmentAgentRuntimeEnv(agent, launchEnv)
			}
			m.applyImportedConfigEnv(launchCtx, rec, launchEnv)
			routeTracker.update(launchCtx, rec.Harness, launchEnv)

			rec = prepared
			return launchEnv, nil
		},
		// The handle that makes this a resume rather than a new conversation.
		ProviderConversationID:             rec.Metadata.ProviderConversationID,
		FreshIfProviderConversationMissing: freshIfMissing,
		ProviderHandoff:                    providerHandoff,
		// Ordinary resumes allocate a fresh generation. Switch recovery reuses
		// the saga's reserved generation until delivery is durably settled so a
		// second restart can still prove exact target ownership.
		ControllerGeneration: controllerGeneration,
		HistoryMode:          historyMode,
		HistoryPolicy:        historyPolicy,
		ControllerReady: func(started ChatStarted) (ChatControllerCommit, error) {
			if rec.NeedsImportResume() && started.ProviderConversationID != importedNativeRef(rec.Metadata.ImportSource).NativeSessionID {
				return ChatControllerCommit{}, errors.Errorf("%w: %w", ports.ErrChatResumeFailed, importNotice("the provider did not resume the original conversation"))
			}

			metadata := rec.Metadata
			if metadata.ImportSource != nil {
				adopted := *metadata.ImportSource
				if !adopted.Adopted {
					through, err := m.importReplayedThrough(ctx, rec.ID)
					if err != nil {
						return ChatControllerCommit{}, err
					}
					adopted.HistoryThrough = through
				}
				adopted.Adopted = true
				metadata.ImportSource = &adopted
			}

			if !rec.BorrowsWorkspace() {
				metadata.WorkspacePath = ws.Path
				metadata.WorkspaceRepoPath = ws.RepoPath
			}
			if ws.Branch != "" {
				metadata.Branch = ws.Branch
			}
			if ws.BaseSHA != "" {
				metadata.DiffBaseSHA, metadata.DiffBaseRef = ws.BaseSHA, ws.BaseRef
			}
			if freshIfMissing && started.ProviderConversationID != rec.Metadata.ProviderConversationID {
				// The provider started fresh in place of a conversation it never
				// persisted. Move the session and its untouched root together.
				if err := m.replaceUnpersistedChatProvider(ctx, rec, started.ProviderConversationID); err != nil {
					completionErr = err
					return ChatControllerCommit{}, err
				}
				// The swap is one-shot: any later call with this id must not retry it.
				rec.Metadata.ProviderConversationID = started.ProviderConversationID
				freshIfMissing = false
			}
			metadata.ProviderConversationID = started.ProviderConversationID
			// A fresh generation per launch: events still arriving from the
			// controller this one replaced carry the old one and are rejected.
			metadata.ControllerGeneration = started.ControllerGeneration
			// Imported and older conversations may not have saved settings yet.
			if rec.Harness == domain.HarnessAgy && !started.LiveReconnect && started.Conversation.ID != "" {
				if started.Conversation.Settings.Model != "" {
					metadata.Model = started.Conversation.Settings.Model
				}
				metadata.Effort = started.Conversation.Settings.ReasoningEffort
			}

			committedConversation, commitErr := m.markChatControllerSpawned(
				ctx, rec.ID, metadata, started.Conversation, started.ProviderBoundary,
				started.CommitProviderHistory, providerHandoff, started.LiveReconnect,
			)
			if commitErr == nil {
				m.recordPromptLaunch(ctx, rec.ID, started.ControllerGeneration, promptKey, started.LiveReconnect)
				// A new provider process has this launch's environment; an
				// adopted live one keeps the launch it was recorded with.
				if !started.LiveReconnect {
					m.forgetClaudeChatLaunch(rec.ID)
					m.recordChatUsageRoute(rec.ID, rec.Harness, started.ProviderConversationID, started.ControllerGeneration, routeTracker.current())
				}
				// Chat retains this callback for controller rebuilds. Consume the
				// reservation after publication so those rebuilds resume normally.
				providerHandoff = nil
				// Rebuilds continue the adopted import; its replay boundary is fixed.
				rec.Metadata.ImportSource = metadata.ImportSource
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
		// Another app can hold an imported conversation after adoption too.
		if rec.Metadata.ImportSource != nil && providerRefusedImportOwnership(err) {
			return RestoreResult{}, ErrSessionOpenElsewhere
		}
		if !errors.Is(err, ports.ErrChatRecoveryInconclusive) && !m.chat.HasLiveChatController(rec.ID) {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			err = errors.Join(err, m.versionMoveStage(cleanup, rec.ID, domain.VersionMoveRetry))
		}
		// The sign-in demand skips sessions under an account override.
		releaseComputerLogin()
		m.requireChatLogin(ctx, rec.ID, err)
		return RestoreResult{}, relaunchFailed("chat start", errors.Errorf("%s %s: resume chat: %w", operation, rec.ID, agentlaunch.RedactError(err, project.Config.Env)))
	}
	commitComputerLogin(ctx)

	restored, err := m.getRecord(ctx, rec.ID)
	if err != nil {
		// StartChat has published the new controller. A failed follow-up read
		// cannot establish that it is safe to put the session back to sleep.
		return RestoreResult{}, errors.Errorf("%w: load resumed chat after native start: %w", ports.ErrChatRecoveryInconclusive, err)
	}
	// Native continuity: the provider still holds the conversation, so the agent
	// resumes with its own history rather than a replayed prompt.
	return RestoreResult{Session: restored, Mode: RestoreModeNative}, nil
}

func (m *Manager) requireChatLogin(ctx context.Context, id domain.SessionID, err error) {
	reason := ""
	for _, sentinel := range []error{ports.ErrChatAuthRequired, ports.ErrAgentAuthRequired} {
		if errors.Is(err, sentinel) {
			reason = sentinel.Error()
			break
		}
	}
	if reason == "" || m.accountOverride(id) != "" {
		return
	}
	store, ok := m.store.(interface {
		RequireSessionLogin(context.Context, domain.SessionID, string, time.Time) error
	})
	if !ok {
		return
	}
	if err := store.RequireSessionLogin(ctx, id, reason, m.clock()); err != nil {
		m.logger.Warn("record chat sign-in demand", "sessionID", id, "error", err)
	}
}

type unpersistedChatProviderStore interface {
	ReplaceUnpersistedChatProvider(ctx context.Context, id domain.SessionID, expectedProviderConversationID, providerConversationID string) error
}

// providerNeverPersisted reports durable proof that the stored provider
// conversation was reserved but never started: the adapter finds no persisted
// history behind the id and AO recorded no conversation activity. Only then may
// a provider that cannot find the id start fresh in its place.
func (m *Manager) providerNeverPersisted(ctx context.Context, rec domain.SessionRecord) bool {
	id := rec.Metadata.ProviderConversationID
	if id == "" {
		return false
	}
	agent, ok := m.agents.Agent(rec.Harness)
	if !ok {
		return false
	}
	handoff, ok := agent.(ports.AgentInterfaceHandoff)
	if !ok {
		return false
	}
	if _, ok := m.store.(unpersistedChatProviderStore); !ok {
		return false
	}
	persisted, err := m.persistedNativeConversationID(ctx, rec, id, handoff)
	return err == nil && persisted == ""
}

func (m *Manager) replaceUnpersistedChatProvider(ctx context.Context, rec domain.SessionRecord, providerConversationID string) error {
	store, ok := m.store.(unpersistedChatProviderStore)
	if !ok {
		return errors.New("replace unpersisted Chat provider: storage is unavailable")
	}
	return store.ReplaceUnpersistedChatProvider(ctx, rec.ID, rec.Metadata.ProviderConversationID, providerConversationID)
}

func (m *Manager) markChatControllerSpawned(
	ctx context.Context,
	id domain.SessionID,
	metadata domain.SessionMetadata,
	conversation domain.ConversationRecord,
	providerBoundary *domain.ConversationBranch,
	commitProviderHistory func(context.Context) error,
	handoff *domain.ChatProviderHandoff,
	liveReconnect bool,
) (domain.ConversationRecord, error) {
	if liveReconnect {
		if providerBoundary != nil {
			return domain.ConversationRecord{}, errors.New("live Chat reconnect cannot replace the provider boundary")
		}
		return conversation, m.lcm.MarkChatReconnected(ctx, id, metadata)
	}
	if handoff != nil && (providerBoundary == nil || commitProviderHistory == nil) {
		return domain.ConversationRecord{}, errors.New("native Chat handoff requires atomic history publication")
	}
	if providerBoundary == nil {
		return conversation, m.lcm.MarkSpawned(ctx, id, metadata)
	}
	var err error
	if commitProviderHistory == nil {
		err = m.lcm.MarkChatSpawned(ctx, id, metadata, *providerBoundary)
	} else {
		prepared, ok := m.lcm.(interface {
			MarkChatSpawnedPrepared(
				context.Context,
				domain.SessionID,
				domain.SessionMetadata,
				domain.ConversationBranch,
				*domain.ChatProviderHandoff,
				func(context.Context) error,
			) error
		})
		if !ok {
			return domain.ConversationRecord{}, errors.New(
				"atomic Chat provider-history persistence is unavailable",
			)
		}
		err = prepared.MarkChatSpawnedPrepared(
			ctx, id, metadata, *providerBoundary, handoff, commitProviderHistory,
		)
	}
	if err != nil {
		return domain.ConversationRecord{}, err
	}
	conversation.ActiveBranchID = providerBoundary.ID
	conversation.SessionID = id
	conversation.UpdatedAt = providerBoundary.CreatedAt
	return conversation, nil
}

func workspaceProjectDirectories(root string, project *ports.WorkspaceProjectInfo) []string {
	if project == nil {
		return nil
	}
	root = filepath.Clean(root)
	directories := make([]string, 0, len(project.Worktrees))
	for _, worktree := range project.Worktrees {
		if worktree.Path == "" || filepath.Clean(worktree.Path) == root {
			continue
		}
		directories = append(directories, worktree.Path)
	}
	return directories
}

func (m *Manager) restoredWorkspaceProjectDirectories(
	ctx context.Context,
	rec domain.SessionRecord,
	project domain.ProjectRecord,
	root string,
) ([]string, error) {
	if project.Kind.WithDefault() != domain.ProjectKindWorkspace {
		return nil, nil
	}
	rows, err := m.store.ListSessionWorktrees(ctx, rec.ID)
	if err != nil {
		return nil, err
	}
	root = filepath.Clean(root)
	directories := make([]string, 0, len(rows))
	for _, row := range rows {
		if row.WorktreePath == "" || filepath.Clean(row.WorktreePath) == root {
			continue
		}
		directories = append(directories, row.WorktreePath)
	}
	return directories, nil
}
