package sessionmanager

import (
	"context"
	"fmt"
	"maps"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionenv"
)

// spawnBot starts a bot session: the bot's home session, or a worker in one
// or more of the bot's repos. It is the bot path's own copy of Spawn, trimmed
// to what bot sessions have: a bot session is always a chat, is never
// prepared ahead, forked, moved or scheduled, and starts synchronously.
func (m *Manager) spawnBot(ctx context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	if cfg.RequestedMode == domain.SessionModeTUI {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", ErrBotChatOnly)
	}
	cfg.RequestedMode = domain.SessionModeChat
	if m.chat == nil {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w: chat mode is not available in this build", ports.ErrChatUnsupported)
	}
	if cfg.RequestedOutput == domain.RequestedOutputArtifact && m.artifactDir("") == "" {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", ErrArtifactOutputUnavailable)
	}
	if cfg.ClientRequestID != "" {
		existing, found, err := m.store.GetSessionByClientRequestID(ctx, cfg.ClientRequestID)
		if err != nil {
			return domain.SessionRecord{}, 0, 0, err
		}
		if found {
			rec, err := replayClientRequest(existing, cfg.ClientRequestHash)
			return rec, 0, 0, err
		}
	}
	resolved, err := m.resolveBotSpawn(ctx, cfg)
	if err != nil {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", err)
	}
	bot := resolved.bot
	agentChoice := botAgent(bot.Settings, cfg.Kind)
	if cfg.Harness == "" {
		cfg.Harness = agentChoice.Harness
	}
	if cfg.Harness == "" {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w: %s", ErrBotNeedsAgent, bot.Name)
	}
	releaseHarness, err := m.beginHarnessUse(cfg.Harness)
	if err != nil {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", err)
	}
	defer releaseHarness()
	if _, ok := m.agents.Agent(cfg.Harness); !ok {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w: %q", ErrUnknownHarness, cfg.Harness)
	}
	agentConfig, err := m.botAgentConfig(ctx, cfg, agentChoice)
	if err != nil {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", err)
	}
	repoEnv := mergedRepoEnv(resolved.repos)
	preflightEnv, err := m.chatPreflightEnv(cfg, repoEnv)
	if err != nil {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", err)
	}
	// Chat is the only interface a bot session has, so an unavailable Chat
	// fails the spawn instead of falling back to a terminal.
	if err := m.preflightChat(ctx, cfg.Harness, agentConfig.Permissions, preflightEnv); err != nil {
		return domain.SessionRecord{}, 0, 0, fmt.Errorf("spawn: %w", agentlaunch.RedactError(err, repoEnv))
	}
	cfg.AgentConfig = agentConfig
	cfg.AgentConfigResolved = true
	NoteSpawnLaunch(ctx, domain.SessionModeChat, false)

	now := m.clock()
	seed := domain.SessionRecord{
		IssueID:             cfg.IssueID,
		ClientRequestID:     cfg.ClientRequestID,
		ClientRequestHash:   cfg.ClientRequestHash,
		Kind:                cfg.Kind,
		CreatedAt:           now,
		UpdatedAt:           now,
		Harness:             cfg.Harness,
		DisplayName:         cfg.DisplayName,
		DisplayNameExplicit: cfg.DisplayNameExplicit,
		Activity:            domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
		Mode:                domain.SessionModeChat,
		Metadata: domain.SessionMetadata{
			Permissions: agentConfig.Permissions,
			RoleAgent:   agentChoice.Harness,
			Model:       agentConfig.Model,
			Effort:      agentConfig.Effort,
		},
		RequestedOutput:    cfg.RequestedOutput,
		OutputType:         domain.SessionOutputNone,
		TerminateOnPRMerge: m.botTerminateOnPRMerge(cfg),
		AutoInjectReview:   true,
		AutoInjectCI:       true,
		BotID:              bot.ID,
		ParentSessionID:    cfg.ParentSessionID,
	}
	if len(resolved.repos) == 1 && cfg.Kind == domain.KindWorker {
		seed.BotRepoID = resolved.repos[0].ID
	}
	var rec domain.SessionRecord
	if cfg.ClientRequestID != "" {
		var fresh bool
		rec, fresh, err = m.store.CreateClientRequestSession(ctx, seed)
		if err == nil && !fresh {
			replay, replayErr := replayClientRequest(rec, cfg.ClientRequestHash)
			return replay, 0, 0, replayErr
		}
	} else {
		rec, err = m.store.CreateSession(ctx, seed)
	}
	if err != nil {
		return domain.SessionRecord{}, 0, 0, wrapSpawnStageEarly(ErrSpawnCreate, err)
	}
	id := rec.ID
	if m.agentAccounts != nil || cfg.AgentAccountID != "" {
		bindErr := ports.ErrAgentAccountUnknown
		if m.agentAccounts != nil {
			bindErr = m.agentAccounts.BindSession(ctx, id, cfg.Harness, cfg.AgentAccountID)
		}
		if bindErr != nil {
			m.rollbackSpawnSeedRow(ctx, id)
			return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnAgentAccount, bindErr)
		}
	}
	artifactDir := m.reserveArtifactDir(id)
	rec.Metadata.ArtifactDir = artifactDir
	if _, err := m.store.UpdateSessionArtifactOutput(ctx, id, artifactDir, rec.OutputType); err != nil {
		m.cleanupArtifactDir(id)
		m.rollbackSpawnSeedRow(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnArtifactDir, err)
	}

	src, err := m.newSessionSource(bot, cfg.Kind, id, resolved.repos, strings.TrimSpace(cfg.BaseBranch))
	if err != nil {
		m.cleanupArtifactDir(id)
		m.rollbackSpawnSeedRowAfterFailure(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	prompt := buildPrompt(cfg)
	systemPrompt, err := m.botSystemPrompt(ctx, src, id, cfg.RequestedOutput, true)
	if err != nil {
		m.cleanupArtifactDir(id)
		m.rollbackSpawnSeedRowAfterFailure(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnPrompt, err)
	}
	systemPromptFile, err := m.prepareSystemPromptFile(id, cfg.Harness, systemPrompt)
	if err != nil {
		m.cleanupArtifactDir(id)
		m.rollbackSpawnSeedRowAfterFailure(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnSystemPrompt, err)
	}
	m.markFreshSessionStatusReady(id)

	created := BeginSpawnStep(ctx, SpawnStepWorktree)
	_, err = m.botWorkspace().Ensure(ctx, src.Folder, src.WorkRepos())
	created(err)
	if err != nil {
		m.rollbackBotSpawnWorkspace(ctx, src)
		m.cleanupArtifactDir(id)
		m.rollbackSpawnSeedRowAfterFailure(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	provisioned := BeginSpawnStep(ctx, SpawnStepSetup)
	// Like a project spawn, setup gets time beyond the request's deadline for
	// every repo's post-create commands.
	var setupCommands []string
	for _, repo := range src.Repos {
		setupCommands = append(setupCommands, repo.Setup.PostCreate...)
	}
	setupCtx, cancelSetup := ports.ExtendSpawnRequestBudget(ctx, postCreateBudget(0, setupCommands))
	err = m.provisionBotRepos(setupCtx, src, nil)
	cancelSetup()
	provisioned(err)
	if err != nil {
		m.rollbackBotSpawnWorkspace(ctx, src)
		m.markSpawnFailedTerminatedAfterFailure(ctx, id, true)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrWorkspaceProvision, err)
	}
	if len(cfg.Attachments) > 0 {
		refs, err := m.writeSpawnAttachments(ctx, id, src.Folder, cfg.Attachments)
		if err != nil {
			m.rollbackBotSpawnWorkspace(ctx, src)
			m.markSpawnFailedTerminatedAfterFailure(ctx, id, true)
			return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnAttachments, err)
		}
		prompt = appendAttachmentReferences(prompt, refs)
	}

	started := BeginSpawnStep(ctx, SpawnStepAgentStart)
	rec, err = m.launchBotChat(ctx, botChatLaunch{
		cfg:              cfg,
		src:              src,
		record:           rec,
		prompt:           prompt,
		systemPrompt:     systemPrompt,
		systemPromptFile: systemPromptFile,
	})
	started(err)
	if err != nil {
		return domain.SessionRecord{}, 0, 0, err
	}
	if cfg.ClientRequestID != "" {
		if err := m.store.CommitClientRequestSession(ctx, id); err != nil {
			return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnCommit, err)
		}
	}
	return rec, len(prompt), len(systemPrompt), nil
}

// botAgentConfig resolves a bot session's agent config: the bot's choice for
// this kind of session, then the request's own values. Effort is kept only
// for agents that take one; the provider checks the model when the chat
// starts.
func (m *Manager) botAgentConfig(ctx context.Context, cfg ports.SpawnConfig, choice domain.RoleOverride) (ports.AgentConfig, error) {
	var base ports.AgentConfig
	if choice.Harness == "" || choice.Harness == cfg.Harness {
		base = choice.AgentConfig
	} else {
		// The bot's model and effort belong to another agent.
		base.Permissions = choice.AgentConfig.Permissions
	}
	// applySpawnAgentConfig fills in Auto, so whether permissions were chosen
	// is read before it.
	explicitPermissions := base.Permissions != "" || cfg.AgentConfig.Permissions != ""
	resolved := applySpawnAgentConfig(base, cfg.AgentConfig)
	if err := validateSpawnModel(cfg.Harness, resolved.Model); err != nil {
		return ports.AgentConfig{}, fmt.Errorf("%w: %s", ErrUnsupportedModel, err.Error())
	}
	if strings.TrimSpace(resolved.Effort) != "" && !harnessTakesEffort(cfg.Harness) {
		if cfg.EffortOverride {
			return ports.AgentConfig{}, fmt.Errorf("%w for harness %q", ports.ErrUnsupportedEffort, cfg.Harness)
		}
		resolved.Effort = ""
	}
	if !explicitPermissions && m.chat != nil {
		// Auto is AO's generic default, not a provider capability. An agent
		// with no alternate modes keeps its native approval behavior.
		if catalog, ok := m.chat.(interface {
			PermissionModes(context.Context, domain.AgentHarness) ([]ports.PermissionMode, error)
		}); ok {
			modes, err := catalog.PermissionModes(ctx, cfg.Harness)
			if err == nil && len(modes) == 1 && modes[0] == ports.PermissionModeDefault {
				resolved.Permissions = ports.PermissionModeDefault
			}
		}
	}
	return resolved, nil
}

// harnessTakesEffort lists the agents that accept an effort level in Chat.
func harnessTakesEffort(harness domain.AgentHarness) bool {
	switch harness {
	case domain.HarnessCodex, domain.HarnessClaudeCode, domain.HarnessCommandCode, domain.HarnessHermes,
		domain.HarnessKiro, domain.HarnessPi, domain.HarnessPrimeAgent, domain.HarnessOpenInterpreter, domain.HarnessGrok:
		return true
	}
	return false
}

// botTerminateOnPRMerge is a bot session's merge policy: the request's, else
// the user's global default.
func (m *Manager) botTerminateOnPRMerge(cfg ports.SpawnConfig) bool {
	if cfg.TerminateOnPRMerge != nil {
		return *cfg.TerminateOnPRMerge
	}
	if m.terminateOnPRMergeDefault != nil {
		return *m.terminateOnPRMergeDefault
	}
	return false
}

// mergedRepoEnv merges the repos' setup env in order; a later repo wins.
func mergedRepoEnv(repos []domain.BotRepo) map[string]string {
	env := map[string]string{}
	for _, repo := range repos {
		maps.Copy(env, repo.Setup.Env)
	}
	return env
}

// provisionBotRepos runs each repo's setup in its worktree: links, then
// post-create commands. only, when not nil, limits it to those repo names. A
// home session's read-only copies get none.
func (m *Manager) provisionBotRepos(ctx context.Context, src SessionSource, only map[string]bool) error {
	if src.Kind == domain.KindBot {
		return nil
	}
	for _, repo := range src.Repos {
		if only != nil && !only[repo.Name] {
			continue
		}
		dir := src.Folder + "/" + repo.Name
		if err := applySymlinks(repo.Path, dir, repo.Setup.Symlinks); err != nil {
			return fmt.Errorf("repo %s: %w", repo.Name, err)
		}
		if err := runPostCreate(ctx, dir, repo.Path, repo.Setup.PostCreate, src.Env, nil); err != nil {
			return fmt.Errorf("repo %s: %w", repo.Name, err)
		}
	}
	return nil
}

// rollbackBotSpawnWorkspace removes what a failed spawn laid out. Nothing in
// it is the user's yet.
func (m *Manager) rollbackBotSpawnWorkspace(ctx context.Context, src SessionSource) {
	cleanup, cancel := spawnRollbackContext(ctx)
	defer cancel()
	if err := m.botWorkspace().Destroy(cleanup, src.Folder, true); err != nil {
		m.logger.Warn("bot spawn: remove session folder after failure", "folder", src.Folder, "error", err)
	}
}

// botLaunchEnv is a bot session's environment: AO's own variables over the
// repos' env, plus AO_BOT_ID, which repo env can neither set nor clear.
func (m *Manager) botLaunchEnv(rec domain.SessionRecord, src SessionSource) (map[string]string, error) {
	env, err := m.runtimeEnvForHarness(rec.ID, "", rec.IssueID, src.Env, rec.Harness)
	if err != nil {
		return nil, err
	}
	env[sessionenv.EnvBotID] = string(src.Bot.ID)
	return env, nil
}

// botChatLaunch is what launchBotChat needs from spawnBot.
type botChatLaunch struct {
	cfg              ports.SpawnConfig
	src              SessionSource
	record           domain.SessionRecord
	prompt           string
	systemPrompt     string
	systemPromptFile string
}

// launchBotChat starts a new bot session's chat controller, marks it spawned
// and sends the opening prompt. On failure it closes whatever started and
// removes the session folder.
func (m *Manager) launchBotChat(ctx context.Context, in botChatLaunch) (domain.SessionRecord, error) {
	id := in.record.ID
	fail := func(stage, err error, controller bool) (domain.SessionRecord, error) {
		if controller {
			m.stopChatAfterSpawnFailure(ctx, id)
		}
		m.rollbackBotSpawnWorkspace(ctx, in.src)
		m.markSpawnFailedTerminatedAfterFailure(ctx, id, true)
		return domain.SessionRecord{}, wrapSpawnStage(id, stage, agentlaunch.RedactError(err, in.src.Env))
	}
	releaseCodexAdmission, err := m.acquireCodexControllerAdmission(ctx, in.cfg.Harness)
	if err != nil {
		return fail(ErrChatController, err, false)
	}
	defer releaseCodexAdmission()
	agentConfig := in.cfg.AgentConfig
	env, err := m.botLaunchEnv(in.record, in.src)
	if err != nil {
		return fail(ErrChatController, err, false)
	}
	if agent, ok := m.agents.Agent(in.cfg.Harness); ok {
		m.augmentAgentRuntimeEnv(agent, env)
		// Track records what preparing adds to the folder, so a later
		// teardown removes it and keeps only the agent's own work.
		if err := m.botWorkspace().Track(in.src.Folder, func() error {
			return m.prepareWorkspace(ctx, agent, id, in.src.Folder, in.systemPrompt, in.systemPromptFile, agentConfig, env, workspaceRestoreContext{})
		}); err != nil {
			return fail(ErrSpawnPrepare, err, false)
		}
	}
	branch := ""
	if in.src.Kind == domain.KindWorker && len(in.src.Repos) > 0 {
		branch = in.src.Repos[0].Branch
	}
	var (
		controllerCommitted bool
		completionErr       error
	)
	_, err = m.chat.StartChat(ctx, ChatStart{
		SessionID:               id,
		Kind:                    in.cfg.Kind,
		Harness:                 in.cfg.Harness,
		DataDir:                 m.dataDir,
		WorkspacePath:           in.src.Folder,
		Env:                     env,
		Model:                   agentConfig.Model,
		Effort:                  agentConfig.Effort,
		Permissions:             agentConfig.Permissions,
		SystemPrompt:            in.systemPrompt,
		FastMode:                in.cfg.FastMode,
		AutoCompactWindow:       in.cfg.AutoCompactWindow,
		MCPServers:              m.aoMCPServers(ctx, in.cfg.Harness, env),
		ExpectedControllerOwner: in.record.ControllerOwner(),
		PrepareControllerEnv: func(launchCtx context.Context, expected domain.SessionControllerOwner) (map[string]string, error) {
			prepared, launchEnv, prepareErr := m.prepareChatControllerEnv(launchCtx, in.record, in.src.Env, expected)
			if prepareErr != nil {
				return nil, fmt.Errorf("%w: %w", ErrSpawnBrowser, prepareErr)
			}
			launchEnv[sessionenv.EnvBotID] = string(in.src.Bot.ID)
			if agent, ok := m.agents.Agent(in.cfg.Harness); ok {
				m.augmentAgentRuntimeEnv(agent, launchEnv)
			}
			in.record = prepared
			return launchEnv, nil
		},
		ControllerReady: func(started ChatStarted) (ChatControllerCommit, error) {
			metadata := domain.SessionMetadata{
				Permissions:               in.record.Metadata.Permissions,
				Branch:                    branch,
				WorkspacePath:             in.src.Folder,
				WorkspaceRepoPath:         in.src.RepoPath(),
				Prompt:                    in.prompt,
				ArtifactDir:               in.record.Metadata.ArtifactDir,
				ProviderConversationID:    started.ProviderConversationID,
				ControllerGeneration:      started.ControllerGeneration,
				BrowserCapabilityVerifier: in.record.Metadata.BrowserCapabilityVerifier,
				Model:                     agentConfig.Model,
				Effort:                    agentConfig.Effort,
				RoleAgent:                 in.record.Metadata.RoleAgent,
			}
			committedConversation, commitErr := m.markChatControllerSpawned(
				ctx, id, metadata, started.Conversation, started.ProviderBoundary,
				started.CommitProviderHistory, nil, started.LiveReconnect,
			)
			completionErr = commitErr
			controllerCommitted = completionErr == nil
			return ChatControllerCommit{
				Conversation: committedConversation,
				ControllerOwner: chatControllerOwner(
					in.record, in.cfg.Harness, started.ProviderConversationID, started.ControllerGeneration,
				),
			}, completionErr
		},
	})
	if err != nil {
		if completionErr != nil {
			return fail(ErrSpawnCommit, completionErr, true)
		}
		return fail(ErrChatController, err, controllerCommitted)
	}
	if in.prompt != "" {
		if _, err := m.chat.StartChatTurn(ctx, id, in.prompt); err != nil {
			return fail(ErrSpawnDeliverPrompt, err, true)
		}
	}
	return m.getRecord(ctx, id)
}

// errBotSession wraps a refusal of an operation bot sessions do not have.
func errBotSession(operation string, id domain.SessionID) error {
	return fmt.Errorf("%s %s: %w", operation, id, ErrBotSessionUnsupported)
}
