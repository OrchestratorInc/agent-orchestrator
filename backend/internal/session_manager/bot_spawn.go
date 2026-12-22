package sessionmanager

import (
	"context"
	"maps"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionenv"
)

// spawnBot starts a bot session: the bot's home session, or a worker in one
// or more of the bot's repos. It is the bot path's own copy of Spawn, trimmed
// to what bot sessions have: a bot session is always a chat, is never
// prepared ahead, forked, moved or scheduled, and starts synchronously.
func (m *Manager) spawnBot(ctx context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	if cfg.RequestedMode == domain.SessionModeTUI {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w", ErrBotChatOnly)
	}
	cfg.RequestedMode = domain.SessionModeChat
	if m.chat == nil {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w: chat mode is not available in this build", ports.ErrChatUnsupported)
	}
	if cfg.RequestedOutput == domain.RequestedOutputArtifact && m.artifactDir("") == "" {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w", ErrArtifactOutputUnavailable)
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
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w", err)
	}
	bot := resolved.bot
	agentChoice := botAgent(bot.Settings, cfg.Kind)
	if cfg.Harness == "" {
		cfg.Harness = agentChoice.Harness
	}
	if cfg.Harness == "" {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w: %s", ErrBotNeedsAgent, bot.Name)
	}
	releaseHarness, err := m.beginHarnessUse(cfg.Harness)
	if err != nil {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w", err)
	}
	// An async home start hands the harness to the background, which
	// releases it when the start settles.
	harnessHandedOff := false
	defer func() {
		if !harnessHandedOff {
			releaseHarness()
		}
	}()
	asyncHome := botHomeStartsInBackground(cfg)
	if _, ok := m.agents.Agent(cfg.Harness); !ok {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w: %q", ErrUnknownHarness, cfg.Harness)
	}
	agentConfig, err := m.botAgentConfig(ctx, cfg, agentChoice)
	if err != nil {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w", err)
	}
	repoEnv := mergedRepoEnv(resolved.repos)
	preflightEnv, err := m.chatPreflightEnv(cfg, repoEnv)
	if err != nil {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w", err)
	}
	// Chat is the only interface a bot session has, so an unavailable Chat
	// fails the spawn instead of falling back to a terminal.
	if err := m.preflightChat(ctx, cfg.Harness, agentConfig.Permissions, preflightEnv); err != nil {
		return domain.SessionRecord{}, 0, 0, errors.Errorf("spawn: %w", agentlaunch.RedactError(err, repoEnv))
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
		TerminateOnPRMerge: m.botTerminateOnPRMerge(cfg, bot.Settings),
		// A worker takes the bot's PR settings, as a project worker takes its
		// project's: review on, CI and review feedback sent unless turned off.
		AutoReviewEnabled: cfg.Kind == domain.KindWorker && bot.Settings.AutoReview,
		AutoInjectReview:  boolOrTrue(bot.Settings.AutoInjectReview),
		AutoInjectCI:      boolOrTrue(bot.Settings.AutoInjectCI),
		BotID:             bot.ID,
		ParentSessionID:   cfg.ParentSessionID,
	}
	if len(resolved.repos) == 1 && cfg.Kind == domain.KindWorker {
		seed.BotRepoID = resolved.repos[0].ID
	}
	// Visible from its first row: a view that opens the home session before
	// its agent is up reads it as starting, not as ready with no controller.
	if asyncHome {
		seed.ProvisionState = domain.SessionProvisionProvisioning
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

	if cfg.Kind == domain.KindWorker && len(resolved.repos) > 0 {
		// Restore reads these to probe only the repos this worker uses.
		used := make([]domain.BotRepoID, 0, len(resolved.repos))
		for _, repo := range resolved.repos {
			used = append(used, repo.ID)
		}
		bots, ok := m.botStore()
		if !ok {
			err = ErrBotsUnavailable
		} else {
			err = bots.SetSessionBotRepos(ctx, id, used)
		}
		if err != nil {
			m.cleanupArtifactDir(id)
			m.rollbackSpawnSeedRow(ctx, id)
			return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnCreate, err)
		}
	}
	src, err := m.newSessionSource(bot, cfg.Kind, id, resolved.repos, strings.TrimSpace(cfg.BaseBranch))
	if err != nil {
		m.cleanupArtifactDir(id)
		m.rollbackSpawnSeedRowAfterFailure(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	prompt := buildPrompt(cfg)
	systemPrompt := m.botSystemPrompt(ctx, src, id, cfg.RequestedOutput, true)
	systemPromptFile, err := m.prepareSystemPromptFile(id, cfg.Harness, systemPrompt)
	if err != nil {
		m.cleanupArtifactDir(id)
		m.rollbackSpawnSeedRowAfterFailure(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnSystemPrompt, err)
	}
	m.markFreshSessionStatusReady(id)

	if asyncHome {
		started, err := m.setProvisionState(ctx, id, domain.SessionProvisionProvisioning, "")
		if err != nil {
			m.cleanupArtifactDir(id)
			m.rollbackSpawnSeedRowAfterFailure(ctx, id)
			return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrSpawnCreate, err)
		}
		harnessHandedOff = true
		m.startBotInBackground(ctx, botChatLaunch{
			cfg:              cfg,
			src:              src,
			record:           started,
			prompt:           prompt,
			systemPrompt:     systemPrompt,
			systemPromptFile: systemPromptFile,
			async:            true,
		}, releaseHarness)
		return started, len(prompt), len(systemPrompt), nil
	}

	created := BeginSpawnStep(ctx, SpawnStepWorktree)
	placed, err := m.placeBotFolder(ctx, id, src)
	created(err)
	if err != nil {
		m.rollbackBotSpawnWorkspace(ctx, src)
		m.cleanupArtifactDir(id)
		m.rollbackSpawnSeedRowAfterFailure(ctx, id)
		return domain.SessionRecord{}, 0, 0, wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	src = placed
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

// placeBotFolder makes a new session's folder with a worktree per repo, and a
// home session's REPOS.md and OBJECTIVE.md, and returns the source it placed.
// A home session is placed under the same per-home lock as SyncBotHome, from
// the bot and its repos read under it: a repo or objective change made while
// the home was starting is never overwritten by what the start began with.
// The launch prompt keeps the start's snapshot; the files are what is current.
func (m *Manager) placeBotFolder(ctx context.Context, id domain.SessionID, src SessionSource) (SessionSource, error) {
	if src.Kind == domain.KindBot {
		defer m.lockBotHome(id)()
		bots, ok := m.botStore()
		if !ok {
			return SessionSource{}, ErrBotsUnavailable
		}
		bot, found, err := bots.GetBot(ctx, src.Bot.ID)
		if err != nil {
			return SessionSource{}, errors.Errorf("load bot %s: %w", src.Bot.ID, err)
		}
		if !found {
			return SessionSource{}, errors.Errorf("%w: %w", ErrBotSessionBotDeleted, domain.ErrBotNotFound)
		}
		repos, err := bots.ListBotRepos(ctx, bot.ID)
		if err != nil {
			return SessionSource{}, errors.Errorf("load repos of bot %s: %w", bot.ID, err)
		}
		if src, err = m.newSessionSource(bot, src.Kind, id, repos, ""); err != nil {
			return SessionSource{}, err
		}
	}
	if err := src.checkReposFileName(); err != nil {
		return SessionSource{}, err
	}
	if _, err := m.botWorkspace().Ensure(ctx, src.Folder, src.WorkRepos()); err != nil {
		return SessionSource{}, err
	}
	return src, m.writeBotHomeFiles(src)
}

// lockBotHome serializes everything that places a home session's copies or
// writes its REPOS.md. It returns the unlock.
func (m *Manager) lockBotHome(id domain.SessionID) func() {
	held, _ := m.botHomeSyncs.LoadOrStore(id, &sync.Mutex{})
	lock, _ := held.(*sync.Mutex)
	lock.Lock()
	return lock.Unlock
}

// writeBotHomeFiles writes a home session's REPOS.md from its repos and its
// OBJECTIVE.md from its bot. Workers have neither. Only Orchestrator writes
// them: an edit the agent made is replaced.
func (m *Manager) writeBotHomeFiles(src SessionSource) error {
	if src.Kind != domain.KindBot {
		return nil
	}
	if err := src.checkReposFileName(); err != nil {
		return err
	}
	if err := m.botWorkspace().WriteReposFile(src.Folder, []byte(src.reposFileText())); err != nil {
		return err
	}
	return m.botWorkspace().WriteObjectiveFile(src.Folder, []byte(botObjectiveFileText(src.Bot)))
}

// checkReposFileName refuses a home session with a repo named REPOS.md or
// OBJECTIVE.md (in any case, for case-insensitive disks): its copy would take
// the place of the file. Names are refused when a repo is added, so only a repo added before
// that rule has one. Removing it from the bot frees the name: the next sync
// drops its copy before REPOS.md is written.
func (s SessionSource) checkReposFileName() error {
	if s.Kind != domain.KindBot {
		return nil
	}
	for _, repo := range s.Repos {
		if domain.IsReservedBotRepoName(repo.Name) {
			return errors.Errorf("%w: repo %q has a name the bot's home folder reserves for its own files; remove it from the bot and add it again under another name", domain.ErrInvalidBotRepo, repo.Name)
		}
	}
	return nil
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
		return ports.AgentConfig{}, errors.Errorf("%w: %s", ErrUnsupportedModel, err.Error())
	}
	inheritedOpenCodeEffort := !cfg.EffortOverride && (cfg.Harness == domain.HarnessOpenCode || cfg.Harness == domain.HarnessOpenCodeV2)
	if strings.TrimSpace(resolved.Effort) != "" && (!botHarnessTakesEffort(cfg.Harness) || inheritedOpenCodeEffort) {
		if cfg.EffortOverride {
			return ports.AgentConfig{}, errors.Errorf("%w for harness %q", ports.ErrUnsupportedEffort, cfg.Harness)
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

// botHarnessTakesEffort reports whether a bot session's agent takes an effort
// level. Bot sessions run in Chat, where Grok takes one too.
func botHarnessTakesEffort(harness domain.AgentHarness) bool {
	return harnessTakesEffortInMode(harness, domain.SessionModeChat) || harness == domain.HarnessGrok
}

// botTerminateOnPRMerge is a bot session's merge policy: off for a bot's home
// session; for a worker, the request's, then the bot's, else the global default.
func (m *Manager) botTerminateOnPRMerge(cfg ports.SpawnConfig, settings domain.BotSettings) bool {
	if cfg.Kind == domain.KindBot {
		return false
	}
	if cfg.TerminateOnPRMerge != nil {
		return *cfg.TerminateOnPRMerge
	}
	if settings.TerminateOnPRMerge != nil {
		return *settings.TerminateOnPRMerge
	}
	if m.terminateOnPRMergeDefault != nil {
		return *m.terminateOnPRMergeDefault
	}
	return true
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
		if !repo.Setup.Trusted(string(src.Bot.ID), repo.Path) || (only != nil && !only[repo.Name]) {
			continue
		}
		dir := src.Folder + "/" + repo.Name
		if err := applySymlinks(repo.Path, dir, repo.Setup.Symlinks); err != nil {
			return errors.Errorf("repo %s: %w", repo.Name, err)
		}
		if err := runPostCreate(ctx, dir, repo.Path, repo.Setup.PostCreate, src.Env, nil); err != nil {
			return errors.Errorf("repo %s: %w", repo.Name, err)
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
	env, err := m.sourceRuntimeEnv(rec, launchSource{env: src.Env, bot: &src}, rec.Harness)
	if err != nil {
		return nil, err
	}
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
	// async is a start that already answered the caller: a failure keeps the
	// session and its folder, marked failed, for Retry, instead of ending it.
	async bool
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
		if in.async {
			return domain.SessionRecord{}, wrapSpawnStage(id, stage, agentlaunch.RedactError(err, in.src.Env))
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
				return nil, errors.Errorf("%w: %w", ErrSpawnBrowser, prepareErr)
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
	// A home's files were written at placement, before its record named its
	// folder, so WriteBotHomeFiles skipped a change saved since. Now the
	// commit has recorded the folder, write them again from the stored bot:
	// a change saved before this is caught here, one saved after it by
	// WriteBotHomeFiles. Before the first turn, so it reads them current.
	if in.src.Kind == domain.KindBot {
		if err := m.WriteBotHomeFiles(ctx, id); err != nil {
			m.logger.Warn("bot home: rewrite home files after start", "sessionID", id, "error", err)
		}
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
	return errors.Errorf("%s %s: %w", operation, id, ErrBotSessionUnsupported)
}

// botHomeStartsInBackground reports whether a spawn is a bot's home session
// whose caller asked not to wait for its agent: the bot is created at once
// and its home session shows as starting until the agent is up.
func botHomeStartsInBackground(cfg ports.SpawnConfig) bool {
	return cfg.Async && cfg.Kind == domain.KindBot && cfg.ClientRequestID == "" && len(cfg.Attachments) == 0
}

// startBotInBackground finishes a bot session's start after the caller has
// its record: the folder and repo copies, their setup, then the agent. It owns
// release, the harness use the spawn began.
func (m *Manager) startBotInBackground(ctx context.Context, in botChatLaunch, release func()) {
	var setup []string
	for _, repo := range in.src.Repos {
		setup = append(setup, repo.Setup.PostCreate...)
	}
	bg, cancel := context.WithTimeout(m.backgroundContext, postCreateBudget(asyncChatSpawnBudget, setup))
	bg = carrySpawnTrace(ctx, bg)
	id := in.record.ID
	// A fresh session: nothing else can have registered a start for it.
	done, _ := m.registerBotStart(id, cancel)
	m.runInBackground(func() {
		defer func() {
			release()
			cancel()
			done()
		}()
		if err := m.runBotStart(bg, in); err != nil {
			m.failAsyncChatSpawn(bg, id, err)
		}
	})
}

// registerBotStart records a bot session's start like a project session's
// background start, so Kill (and so a bot delete) cancels it and waits for it
// before tearing the session down and removing its folder: nothing writes
// there afterwards. ok is false when a start is already registered for the
// session; done unregisters this one and must be called once it has ended.
func (m *Manager) registerBotStart(id domain.SessionID, cancel context.CancelFunc) (done func(), ok bool) {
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

// runBotStart makes a bot session's folder and repo copies, runs their setup
// and starts its agent, then marks the session ready.
func (m *Manager) runBotStart(ctx context.Context, in botChatLaunch) error {
	id := in.record.ID
	// A kill cancels the start; stop before the next write.
	if err := ctx.Err(); err != nil {
		return wrapSpawnStage(id, ErrSpawnCreate, err)
	}
	created := BeginSpawnStep(ctx, SpawnStepWorktree)
	placed, err := m.placeBotFolder(ctx, id, in.src)
	created(err)
	if err != nil {
		return wrapSpawnStage(id, ErrWorkspaceCreate, err)
	}
	in.src = placed
	if err := ctx.Err(); err != nil {
		return wrapSpawnStage(id, ErrSpawnCreate, err)
	}
	provisioned := BeginSpawnStep(ctx, SpawnStepSetup)
	err = m.provisionBotRepos(ctx, in.src, nil)
	provisioned(err)
	if err != nil {
		return wrapSpawnStage(id, ErrWorkspaceProvision, err)
	}
	if err := ctx.Err(); err != nil {
		return wrapSpawnStage(id, ErrSpawnCreate, err)
	}
	started := BeginSpawnStep(ctx, SpawnStepAgentStart)
	_, err = m.launchBotChat(ctx, in)
	started(err)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return wrapSpawnStage(id, ErrSpawnCreate, err)
	}
	return m.finishBotStart(ctx, id)
}

// finishBotStart delivers what was sent while the session was starting (the
// chat service queues every send until the session is ready: the user's first
// message, and worker reports), then marks it ready.
func (m *Manager) finishBotStart(ctx context.Context, id domain.SessionID) error {
	// Attachments sent while it was starting reached only durable storage;
	// put them in the folder before the messages that name them go out.
	if err := m.restoreBotAttachments(ctx, id); err != nil {
		return wrapSpawnStage(id, ErrSpawnAttachments, err)
	}
	if err := m.chat.DrainChatQueue(ctx, id); err != nil {
		return wrapSpawnStage(id, ErrSpawnDeliverPrompt, err)
	}
	if _, err := m.setProvisionState(ctx, id, domain.SessionProvisionReady, ""); err != nil {
		return wrapSpawnStage(id, ErrSpawnCommit, err)
	}
	return nil
}

// restoreBotAttachments copies a bot session's attachments from durable
// storage into its folder. Unlike a project worktree, the folder is not a
// repo, so there is nothing to exclude them from.
func (m *Manager) restoreBotAttachments(ctx context.Context, id domain.SessionID) error {
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return err
	}
	if rec.Metadata.WorkspacePath == "" {
		return nil
	}
	_, err = m.attachments.MaterializeWorkspace(ctx, id, rec.Metadata.WorkspacePath, nil)
	return err
}

// retryFailedBotStart starts again a bot session whose start in the
// background failed, rebuilt from its record and its bot as they are now. It
// waits for the start; a failure is recorded on the session again. It is
// registered like the first start, so a kill (a bot delete) cancels it and
// waits for it, and a second retry meanwhile is refused.
func (m *Manager) retryFailedBotStart(ctx context.Context, rec domain.SessionRecord) (RestoreResult, error) {
	id := rec.ID
	if m.chat == nil {
		return RestoreResult{}, errors.Errorf("retry start %s: %w", id, ports.ErrChatUnsupported)
	}
	src, err := m.sessionSource(ctx, rec)
	if err != nil {
		return RestoreResult{}, errors.Errorf("retry start %s: %w", id, err)
	}
	var setup []string
	for _, repo := range src.Repos {
		setup = append(setup, repo.Setup.PostCreate...)
	}
	// Detached from the request, like the first start: a closed browser must
	// not leave the session half started.
	startCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), postCreateBudget(asyncChatSpawnBudget, setup))
	defer cancel()
	done, ok := m.registerBotStart(id, cancel)
	if !ok {
		return RestoreResult{}, errors.Errorf("retry start %s: %w", id, ErrResumeInProgress)
	}
	defer done()
	if _, err := m.setProvisionState(startCtx, id, domain.SessionProvisionProvisioning, ""); err != nil {
		return RestoreResult{}, err
	}
	if m.chat.HasLiveChatController(id) {
		// The agent is up; only the queue and the ready mark were left.
		if err := m.finishBotStart(startCtx, id); err != nil {
			// Like a project session's retry: the live agent stays; only
			// the failure is recorded, for another Retry.
			cleanupCtx, cancelCleanup := spawnRollbackContext(startCtx)
			defer cancelCleanup()
			if _, writeErr := m.setProvisionStateCause(cleanupCtx, id, domain.SessionProvisionFailed, err.Error(), err); writeErr != nil {
				return RestoreResult{}, errors.Join(err, writeErr)
			}
			return RestoreResult{}, err
		}
		ready, err := m.getRecord(startCtx, id)
		return RestoreResult{Session: ready, Mode: RestoreModeNative}, err
	}
	systemPrompt := m.botSystemPrompt(startCtx, src, id, rec.RequestedOutput, true)
	systemPromptFile, err := m.prepareSystemPromptFile(id, rec.Harness, systemPrompt)
	if err != nil {
		m.failAsyncChatSpawn(startCtx, id, wrapSpawnStage(id, ErrSpawnSystemPrompt, err))
		return RestoreResult{}, err
	}
	cfg := ports.SpawnConfig{
		Kind:    rec.Kind,
		Harness: rec.Harness,
		AgentConfig: ports.AgentConfig{
			Permissions: rec.Metadata.Permissions,
			Model:       rec.Metadata.Model,
			Effort:      rec.Metadata.Effort,
		},
		AgentConfigResolved: true,
	}
	if err := m.runBotStart(startCtx, botChatLaunch{
		cfg: cfg, src: src, record: rec, systemPrompt: systemPrompt, systemPromptFile: systemPromptFile, async: true,
	}); err != nil {
		m.failAsyncChatSpawn(startCtx, id, err)
		return RestoreResult{}, err
	}
	ready, err := m.getRecord(startCtx, id)
	return RestoreResult{Session: ready, Mode: RestoreModeNative}, err
}
