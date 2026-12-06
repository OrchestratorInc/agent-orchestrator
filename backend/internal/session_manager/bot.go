package sessionmanager

// Bot sessions run on their own path. Nothing here builds, loads or passes a
// project record: a bot session is described by a SessionSource built from
// its bot and the bot's repos, and the session manager's project code is
// never asked to handle one. Each lifecycle entry point (spawn, restore,
// resume, kill, delete) checks isBotSession first and hands bot sessions to
// the functions in bot_spawn.go and bot_lifecycle.go.

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/workspace/botrepos"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionenv"
)

// Bot session errors. Each is phrased so a bot can relay it to the user.
var (
	// ErrBotsUnavailable reports a store without bot persistence.
	ErrBotsUnavailable = errors.New("bots are not available")
	// ErrBotRepoUnavailable reports a bot repo git could not read, so the
	// repos a worker worked in cannot be told. Retry once the repo is back.
	ErrBotRepoUnavailable = errors.New("a bot repo could not be read; try again once it is available")
	// ErrBotSpawnInvalid reports a bot spawn shape the daemon refuses.
	ErrBotSpawnInvalid = errors.New("invalid bot spawn")
	// ErrBotChatOnly reports a terminal request a bot session refuses: a bot
	// session always starts in Chat, and a bot's home session stays there.
	// Its workers may switch to Terminal UI afterwards.
	ErrBotChatOnly = errors.New("a bot's sessions start in Chat, and its home session stays there")
	// ErrBotSessionBotDeleted reports a session whose bot was deleted. It has
	// no bot left to take its repos, env and instructions from, so it cannot
	// start again in either interface. It wraps domain.ErrBotNotFound.
	ErrBotSessionBotDeleted = errors.New("this session's bot was deleted, so the session cannot start again")
	// ErrBotNeedsAgent reports a bot with no agent chosen for the session.
	ErrBotNeedsAgent = errors.New("choose an agent for this bot")
	// ErrBotSessionUnsupported reports an operation bot sessions do not have
	// yet (forks, Cloud moves, account switches).
	ErrBotSessionUnsupported = errors.New("not available for a bot's sessions yet")
)

// botStore is the optional bot read boundary. Embedders without bot
// persistence have no bot sessions.
type botStore interface {
	GetBot(ctx context.Context, id domain.BotID) (domain.Bot, bool, error)
	ListBotRepos(ctx context.Context, botID domain.BotID) ([]domain.BotRepo, error)
	SetSessionBotRepos(ctx context.Context, sessionID domain.SessionID, repos []domain.BotRepoID) error
	ListSessionBotRepoIDs(ctx context.Context, sessionID domain.SessionID) ([]domain.BotRepoID, error)
}

func (m *Manager) botStore() (botStore, bool) {
	bots, ok := m.store.(botStore)
	return bots, ok
}

// botWorkspace lays out bot session folders under <data>/bots.
func (m *Manager) botWorkspace() *botrepos.Workspace {
	return botrepos.New(filepath.Join(m.dataDir, domain.BotsDirName))
}

// isBotSession reports a session that runs on the bot path: one a bot
// started, or one whose folder is under the bots root (its bot was deleted,
// which clears the link). Such a session never touches project code.
func (m *Manager) isBotSession(rec domain.SessionRecord) bool {
	if rec.ProjectID != "" {
		return false
	}
	if rec.BotID != "" || rec.Kind == domain.KindBot {
		return true
	}
	path := rec.Metadata.WorkspacePath
	if path == "" || m.dataDir == "" {
		return false
	}
	rel, err := filepath.Rel(filepath.Join(m.dataDir, domain.BotsDirName), path)
	return err == nil && rel != "." && !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel)
}

// launchSource is what a launch takes from where its session belongs: the
// env config merged under AO's own variables (the project's, or a bot
// session's repo env) and, for a bot session, its source, which adds
// AO_BOT_ID and the bot's system prompt. The launch paths shared by project
// and bot sessions (Terminal UI, interface and agent switches) read it, so a
// bot worker launches the same way in either interface.
type launchSource struct {
	env       map[string]string
	envRemove []string
	bot       *SessionSource
}

// launchSourceFor resolves rec's launch source. project is rec's loaded
// project, empty for a bot session.
func (m *Manager) launchSourceFor(ctx context.Context, rec domain.SessionRecord, project domain.ProjectRecord) (launchSource, error) {
	if !m.isBotSession(rec) {
		return launchSource{env: project.Config.Env, envRemove: project.Config.EnvRemove}, nil
	}
	src, err := m.sessionSource(ctx, rec)
	if err != nil {
		return launchSource{}, err
	}
	return launchSource{env: src.Env, bot: &src}, nil
}

// tag adds what AO sets for the source itself to a launch env built from it.
func (l launchSource) tag(env map[string]string) map[string]string {
	if l.bot != nil && env != nil {
		env[sessionenv.EnvBotID] = string(l.bot.Bot.ID)
	}
	return env
}

// sourceRuntimeEnv is runtimeEnvForHarness for rec's launch source.
func (m *Manager) sourceRuntimeEnv(rec domain.SessionRecord, l launchSource, harness domain.AgentHarness) (map[string]string, error) {
	env, err := m.runtimeEnvForHarness(rec.ID, rec.ProjectID, rec.IssueID, l.env, harness, l.envRemove)
	return l.tag(env), err
}

// trackLaunchFiles runs prepare, which may write agent files (hooks, skills,
// settings) into the session folder. For a bot session it records each file
// prepare adds, as spawn and resume do, so the folder's cleanup knows
// Orchestrator put them there and a kill still removes the folder.
func (m *Manager) trackLaunchFiles(l launchSource, prepare func() error) error {
	if l.bot == nil {
		return prepare()
	}
	return m.botWorkspace().Track(l.bot.Folder, prepare)
}

// launchSystemPrompt is rec's standing instructions: the bot's for a bot session,
// the project's otherwise.
func (m *Manager) launchSystemPrompt(ctx context.Context, rec domain.SessionRecord, l launchSource, chat bool) (string, error) {
	if l.bot != nil {
		return m.botSystemPrompt(ctx, *l.bot, rec.ID, rec.RequestedOutput, chat), nil
	}
	return m.buildSystemPrompt(ctx, rec.Kind, rec.ProjectID, rec.ID, rec.RequestedOutput, chat)
}

// SessionSource is everything a bot session needs to start, restore or end,
// with no project in it. It is built from the bot and its repos each time,
// never saved, so a session always runs on its bot as it is now.
type SessionSource struct {
	Bot  domain.Bot
	Kind domain.SessionKind
	// Folder is the session's folder: bots/<bot>/<session>.
	Folder string
	// Repos are the worktrees in Folder. A worker's are on its own branch;
	// the home session's are read-only copies. A worker with none is a
	// scratch worker: Folder is a plain folder, with no branch or PR.
	Repos []SourceRepo
	// Agent is the bot's agent choice for this kind of session.
	Agent domain.RoleOverride
	// Env is the repos' environment, merged in repo order.
	Env map[string]string
	// repoWorker marks a worker spawned on repos, from its record, so it is
	// never taken for a scratch worker after its repos or branches are gone.
	repoWorker bool
}

// SourceRepo is one repo of a SessionSource.
type SourceRepo struct {
	botrepos.Repo
	ID            domain.BotRepoID
	OriginURL     string
	DefaultBranch string
	Setup         domain.BotRepoSetup
}

// WorkRepos is the worktree layout of the source's repos.
func (s SessionSource) WorkRepos() []botrepos.Repo {
	out := make([]botrepos.Repo, 0, len(s.Repos))
	for _, repo := range s.Repos {
		out = append(out, repo.Repo)
	}
	return out
}

// Scratch reports a scratch worker: a worker with no repo, working in a
// plain folder.
func (s SessionSource) Scratch() bool {
	return s.Kind == domain.KindWorker && len(s.Repos) == 0 && !s.repoWorker
}

// RepoPath is the clone a single-repo session's worktree came from; empty for
// none or several.
func (s SessionSource) RepoPath() string {
	if len(s.Repos) != 1 {
		return ""
	}
	return s.Repos[0].Path
}

// botAgent is the bot's agent choice for a kind of session. A bot that names
// one agent uses it for both its home session and its workers.
func botAgent(settings domain.BotSettings, kind domain.SessionKind) domain.RoleOverride {
	primary, fallback := settings.Worker, settings.Orchestrator
	if kind == domain.KindBot {
		primary, fallback = settings.Orchestrator, settings.Worker
	}
	if primary.Harness == "" {
		return fallback
	}
	return primary
}

// botWorkerBranch is a worker's branch, the same in each of its repos.
func (m *Manager) botWorkerBranch(id domain.SessionID) string {
	return aoBranch(generatedBranchNamespace(m.dataDir), string(id), "root")
}

// newSessionSource builds the source for a session of bot. repos are the
// bot's repos: a new session gets all of them.
func (m *Manager) newSessionSource(bot domain.Bot, kind domain.SessionKind, id domain.SessionID, repos []domain.BotRepo, baseRef string) (SessionSource, error) {
	folder, err := m.botWorkspace().SessionDir(string(bot.ID), string(id))
	if err != nil {
		return SessionSource{}, err
	}
	src := SessionSource{Bot: bot, Kind: kind, Folder: folder, Agent: botAgent(bot.Settings, kind), Env: map[string]string{}}
	for _, repo := range repos {
		ref := repo.DefaultBranch
		branch := ""
		if kind == domain.KindWorker {
			branch = m.botWorkerBranch(id)
			if baseRef != "" {
				ref = baseRef
			}
		}
		src.Repos = append(src.Repos, SourceRepo{
			Repo:          botrepos.Repo{Name: repo.Name, Path: repo.Path, Ref: ref, Branch: branch},
			ID:            repo.ID,
			OriginURL:     repo.OriginURL,
			DefaultBranch: repo.DefaultBranch,
			Setup:         repo.Setup,
		})
		for key, value := range repo.Setup.Env {
			src.Env[key] = value
		}
	}
	return src, nil
}

// botSpawn is a resolved bot spawn: the bot and its repos, all of which the
// session gets. A worker of a bot with no repos is a scratch worker.
type botSpawn struct {
	bot   domain.Bot
	repos []domain.BotRepo
}

// isBotSpawn reports whether a spawn belongs on the bot path, filling in the
// bot from the parent session. A worker's bot is never taken from the
// caller: it comes from the parent session, so a session can only start work
// for its own bot.
func (m *Manager) isBotSpawn(ctx context.Context, cfg *ports.SpawnConfig) (bool, error) {
	// A bot session is never forked, into a project or anywhere else.
	if cfg.Fork != nil && cfg.Fork.SourceSessionID != "" {
		source, ok, err := m.store.GetSession(ctx, cfg.Fork.SourceSessionID)
		if err != nil {
			return false, errors.Errorf("load fork source %s: %w", cfg.Fork.SourceSessionID, err)
		}
		if ok && m.isBotSession(source) {
			return false, errors.Errorf("fork: %w", ErrBotSessionUnsupported)
		}
	}
	if cfg.ProjectID != "" {
		if cfg.BotID != "" || cfg.Kind == domain.KindBot {
			return false, errors.Errorf("%w: a bot session has no project", ErrBotSpawnInvalid)
		}
		return false, nil
	}
	if cfg.ParentSessionID != "" {
		parent, ok, err := m.store.GetSession(ctx, cfg.ParentSessionID)
		if err != nil {
			return false, errors.Errorf("load parent session %s: %w", cfg.ParentSessionID, err)
		}
		parentBot := domain.BotID("")
		if ok && parent.ProjectID == "" {
			parentBot = parent.BotID
		}
		if parentBot != "" && parent.Kind != domain.KindBot {
			// A worker inherits its bot's environment, so a plain `ao spawn`
			// in it would land here: only the bot's home session starts
			// workers.
			return false, errors.Errorf("%w: a bot worker starts from its bot's home session, not from another worker; ask the bot", ErrBotSpawnInvalid)
		}
		switch {
		case cfg.BotID == "":
			cfg.BotID = parentBot
		case cfg.BotID != parentBot:
			// The bot comes from the parent, never from the caller alone.
			return false, errors.Errorf("%w: session %s is not bot %s's", ErrBotSpawnInvalid, cfg.ParentSessionID, cfg.BotID)
		}
	}
	if cfg.BotID == "" && cfg.Kind != domain.KindBot {
		return false, nil
	}
	if cfg.Kind != domain.KindBot && cfg.ParentSessionID == "" {
		// A worker's bot comes from its parent, never from the caller alone.
		return false, errors.Errorf("%w: a bot worker starts from its bot's home session", ErrBotSpawnInvalid)
	}
	return true, nil
}

// resolveBotSpawn checks a bot spawn and loads its bot and repos.
func (m *Manager) resolveBotSpawn(ctx context.Context, cfg ports.SpawnConfig) (botSpawn, error) {
	bots, ok := m.botStore()
	if !ok {
		return botSpawn{}, ErrBotsUnavailable
	}
	if cfg.BotID == "" {
		return botSpawn{}, errors.Errorf("%w: no bot named", ErrBotSpawnInvalid)
	}
	if cfg.TaskPreparation != "" || cfg.Fork != nil || cfg.Transfer != nil || cfg.AutomationRunID != nil {
		return botSpawn{}, errors.Errorf("%w: prepared, forked, moved and scheduled sessions are not bot sessions yet", ErrBotSpawnInvalid)
	}
	if strings.TrimSpace(cfg.Branch) != "" {
		return botSpawn{}, errors.Errorf("%w: a bot session's branch is chosen by the bot", ErrBotSpawnInvalid)
	}
	bot, found, err := bots.GetBot(ctx, cfg.BotID)
	if err != nil {
		return botSpawn{}, errors.Errorf("load bot %s: %w", cfg.BotID, err)
	}
	if !found {
		return botSpawn{}, domain.ErrBotNotFound
	}
	if cfg.Kind != domain.KindBot && cfg.Kind != domain.KindWorker {
		return botSpawn{}, errors.Errorf("%w: a bot starts %q sessions only from its home session", ErrBotSpawnInvalid, cfg.Kind)
	}
	repos, err := bots.ListBotRepos(ctx, bot.ID)
	if err != nil {
		return botSpawn{}, errors.Errorf("load repos of bot %s: %w", bot.ID, err)
	}
	if cfg.Kind == domain.KindWorker && len(repos) == 0 && strings.TrimSpace(cfg.BaseBranch) != "" {
		return botSpawn{}, errors.Errorf("%w: this bot has no repos yet, so its worker gets a scratch folder with no base branch", ErrBotSpawnInvalid)
	}
	if cfg.Kind == domain.KindWorker {
		// A worker gets a worktree in every repo, so each must still be usable
		// before any folder or row is made for it.
		for _, repo := range repos {
			if err := checkBotRepoFolder(ctx, repo); err != nil {
				return botSpawn{}, err
			}
		}
	}
	return botSpawn{bot: bot, repos: repos}, nil
}

// ErrBotRepoBroken reports a bot repo whose folder is gone or is no longer a
// Git repo with a commit, so no worktree can be cut from it.
var ErrBotRepoBroken = errors.New("repo is no longer usable")

// checkBotRepoFolder turns a repo that broke after it was added (moved,
// deleted, its .git removed) into one clear error the bot can relay, before
// any folder or row is made for the worker.
func checkBotRepoFolder(ctx context.Context, repo domain.BotRepo) error {
	broken := func(why string) error {
		return errors.Errorf("%w: %q %s (%s). Remove it and add it again in the bot's side panel", ErrBotRepoBroken, repo.Name, why, repo.Path)
	}
	if info, err := os.Stat(repo.Path); err != nil || !info.IsDir() {
		return broken("is missing")
	}
	cmd := aoprocess.CommandContext(ctx, "git", "-C", repo.Path, "rev-parse", "--verify", "--quiet", "HEAD")
	if err := cmd.Run(); err != nil {
		return broken("is no longer a Git repo with a commit")
	}
	return nil
}

// sessionSource rebuilds an existing bot session's source from its bot as it
// is now. The home session gets every current repo. A worker gets the
// current repos that still have its branch, so a repo removed from the bot
// drops out and the repos it worked in are found without being stored. A
// scratch worker has no branch in any repo, so it stays a scratch worker
// when repos are added to its bot later.
func (m *Manager) sessionSource(ctx context.Context, rec domain.SessionRecord) (SessionSource, error) {
	bots, ok := m.botStore()
	if !ok {
		return SessionSource{}, ErrBotsUnavailable
	}
	if rec.BotID == "" {
		return SessionSource{}, errors.Errorf("%w: %w", ErrBotSessionBotDeleted, domain.ErrBotNotFound)
	}
	bot, found, err := bots.GetBot(ctx, rec.BotID)
	if err != nil {
		return SessionSource{}, errors.Errorf("load bot %s: %w", rec.BotID, err)
	}
	if !found {
		return SessionSource{}, errors.Errorf("%w: %w", ErrBotSessionBotDeleted, domain.ErrBotNotFound)
	}
	all, err := bots.ListBotRepos(ctx, rec.BotID)
	if err != nil {
		return SessionSource{}, errors.Errorf("load repos of bot %s: %w", rec.BotID, err)
	}
	repos := all
	if rec.Kind != domain.KindBot {
		repos = nil
		branch := m.botWorkerBranch(rec.ID)
		used, err := bots.ListSessionBotRepoIDs(ctx, rec.ID)
		if err != nil {
			return SessionSource{}, err
		}
		for _, repo := range botWorkerCandidates(rec, all, used) {
			has, err := m.botWorkspace().HasBranch(ctx, repo.Path, branch)
			if err != nil {
				// Unreadable is not "never worked there": refuse, so a
				// restore can be retried once the repo is back, instead of
				// resuming the worker without it.
				return SessionSource{}, errors.Errorf("%w: repo %s: %w", ErrBotRepoUnavailable, repo.Name, err)
			}
			if has {
				repos = append(repos, repo)
			}
		}
	}
	src, err := m.newSessionSource(bot, rec.Kind, rec.ID, repos, "")
	if err != nil {
		return SessionSource{}, err
	}
	// A repo worker's record keeps its branch: it stays a repo worker even
	// when none of its repos still has that branch.
	src.repoWorker = rec.Kind == domain.KindWorker && rec.Metadata.Branch != ""
	return src, nil
}

// botWorkerCandidates are the bot repos a worker may have worked in, so
// restore probes only those: none for a scratch worker (no branch), and the
// repos recorded at spawn otherwise, in the order chosen. A repo removed from the bot drops out of
// that record, so a worker whose repos were all removed probes none. Every
// repo worker records its repos at spawn (bot workers never ran before
// that), so there is no fallback to the bot's other repos.
func botWorkerCandidates(rec domain.SessionRecord, all []domain.BotRepo, used []domain.BotRepoID) []domain.BotRepo {
	if rec.Metadata.Branch == "" || len(used) == 0 {
		return nil
	}
	// In the order chosen at spawn: a later repo's setup env wins.
	byID := make(map[domain.BotRepoID]domain.BotRepo, len(all))
	for _, repo := range all {
		byID[repo.ID] = repo
	}
	var out []domain.BotRepo
	for _, id := range used {
		if repo, ok := byID[id]; ok {
			out = append(out, repo)
		}
	}
	return out
}

func (s SessionSource) promptContext() botPromptContext {
	c := botPromptContext{Bot: s.Bot, Scratch: s.Scratch()}
	if s.Kind == domain.KindBot {
		c.ReposFile = s.reposFileText()
		return c
	}
	for _, repo := range s.Repos {
		c.Worked = append(c.Worked, repo.Name)
	}
	return c
}

// reposFileText is the home session's REPOS.md, from its repos.
func (s SessionSource) reposFileText() string { return botReposFileText(s.Repos) }
