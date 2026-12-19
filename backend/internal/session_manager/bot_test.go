package sessionmanager

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/workspace/botrepos"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionenv"
)

// botFakeStore adds bot reads to the shared fakeStore.
type botFakeStore struct {
	*fakeStore
	bots         map[domain.BotID]domain.Bot
	repos        map[domain.BotID][]domain.BotRepo
	sessionRepos map[domain.SessionID][]domain.BotRepoID
	getBotErr    error
}

func (s *botFakeStore) SetSessionBotRepos(_ context.Context, id domain.SessionID, repos []domain.BotRepoID) error {
	if s.sessionRepos == nil {
		s.sessionRepos = map[domain.SessionID][]domain.BotRepoID{}
	}
	s.sessionRepos[id] = append(s.sessionRepos[id], repos...)
	return nil
}

// ListSessionBotRepoIDs keeps only repos the bot still has, as the real
// store's cascade does.
func (s *botFakeStore) ListSessionBotRepoIDs(_ context.Context, id domain.SessionID) ([]domain.BotRepoID, error) {
	var out []domain.BotRepoID
	for _, repoID := range s.sessionRepos[id] {
		for _, repos := range s.repos {
			for _, repo := range repos {
				if repo.ID == repoID {
					out = append(out, repoID)
				}
			}
		}
	}
	return out, nil
}

func (s *botFakeStore) GetBot(_ context.Context, id domain.BotID) (domain.Bot, bool, error) {
	if s.getBotErr != nil {
		return domain.Bot{}, false, s.getBotErr
	}
	bot, ok := s.bots[id]
	return bot, ok, nil
}

func (s *botFakeStore) ListBotRepos(_ context.Context, id domain.BotID) ([]domain.BotRepo, error) {
	return s.repos[id], nil
}

type botFixture struct {
	m        *Manager
	st       *botFakeStore
	rt       *fakeRuntime
	ws       *fakeWorkspace
	chat     *recordingLauncher
	dataDir  string
	web, api string
}

// newBotFixture is a manager with one bot, bot-1, that has two real git repos.
func newBotFixture(t *testing.T) *botFixture {
	t.Helper()
	f := &botFixture{dataDir: t.TempDir(), web: newManagerGitRepo(t), api: newManagerGitRepo(t)}
	f.st = &botFakeStore{
		fakeStore: newFakeStore(),
		bots: map[domain.BotID]domain.Bot{
			"bot-1": {
				ID: "bot-1", OwnerID: domain.LocalBotOwnerID, Name: "Sentry Fixer", Color: "blue",
				Settings: domain.BotSettings{
					Version:      domain.BotSettingsVersion,
					Orchestrator: domain.RoleOverride{Harness: domain.HarnessClaudeCode},
				},
				Runtime: domain.BotRuntimeLocal,
			},
		},
		repos: map[domain.BotID][]domain.BotRepo{
			"bot-1": {
				{ID: "repo-web", BotID: "bot-1", Name: "web", Path: f.web, DefaultBranch: "main",
					Setup: domain.BotRepoSetup{Env: map[string]string{"FROM_REPO": "1", sessionenv.EnvBotID: "spoofed"}}},
				{ID: "repo-api", BotID: "bot-1", Name: "api", Path: f.api, DefaultBranch: "main"},
			},
		},
	}
	f.rt = &fakeRuntime{}
	f.ws = &fakeWorkspace{}
	f.chat = &recordingLauncher{}
	lookPath := func(string) (string, error) { return "/bin/true", nil }
	f.m = New(Deps{Runtime: f.rt, Agents: fakeAgents{}, Workspace: f.ws, Store: f.st, Messenger: &fakeMessenger{}, Chat: f.chat,
		Lifecycle: &fakeLCM{store: f.st.fakeStore}, LookPath: lookPath, DataDir: f.dataDir})
	return f
}

func (f *botFixture) folder(id domain.SessionID) string {
	return filepath.Join(f.dataDir, domain.BotsDirName, "bot-1", string(id))
}

func (f *botFixture) spawnHome(t *testing.T) domain.SessionRecord {
	t.Helper()
	home, _, _, err := f.m.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindBot, BotID: "bot-1", DisplayName: "Sentry Fixer", DisplayNameExplicit: true})
	if err != nil {
		t.Fatalf("spawn home: %v", err)
	}
	return home
}

// spawnWorker starts a worker from home, as `ao spawn` in it does. It gets
// every one of the bot's repos.
func (f *botFixture) spawnWorker(t *testing.T, home domain.SessionRecord) domain.SessionRecord {
	t.Helper()
	worker, _, _, err := f.m.Spawn(context.Background(), ports.SpawnConfig{
		Kind: domain.KindWorker, ParentSessionID: home.ID, Prompt: "Fix the login crash",
	})
	if err != nil {
		t.Fatalf("spawn worker: %v", err)
	}
	return worker
}

func headOf(t *testing.T, dir string) string {
	t.Helper()
	return strings.TrimSpace(runManagerGit(t, dir, "rev-parse", "--abbrev-ref", "HEAD"))
}

func TestBotHomeRunsInItsOwnFolderWithReadOnlyRepoCopies(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)

	rec := f.st.sessions[home.ID]
	if rec.Kind != domain.KindBot || rec.BotID != "bot-1" || rec.ProjectID != "" || rec.BotRepoID != "" {
		t.Fatalf("home record = kind %q bot %q project %q repo %q", rec.Kind, rec.BotID, rec.ProjectID, rec.BotRepoID)
	}
	folder := f.folder(home.ID)
	if rec.Metadata.WorkspacePath != folder || rec.Metadata.Branch != "" {
		t.Fatalf("home folder = %q branch %q, want %q and no branch", rec.Metadata.WorkspacePath, rec.Metadata.Branch, folder)
	}
	for _, name := range []string{"web", "api"} {
		if got := headOf(t, filepath.Join(folder, name)); got != "HEAD" {
			t.Fatalf("home copy of %s is on %q, want detached", name, got)
		}
	}
	if f.ws.createCount != 0 {
		t.Fatalf("the project workspace was used %d times for a bot session", f.ws.createCount)
	}
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat || len(f.chat.started) != 1 {
		t.Fatalf("home mode = %q, chat starts = %d; a bot is always a chat", rec.Mode, len(f.chat.started))
	}
	start := f.chat.started[0]
	if start.WorkspacePath != folder || start.ProjectID != "" {
		t.Fatalf("chat started in %q for project %q", start.WorkspacePath, start.ProjectID)
	}
	if got := start.Env[sessionenv.EnvBotID]; got != "bot-1" {
		t.Fatalf("%s = %q, want bot-1 (repo env must not override it)", sessionenv.EnvBotID, got)
	}

	// Orchestrator wrote REPOS.md: one line per repo, no clone paths.
	reposFile, err := os.ReadFile(filepath.Join(folder, domain.BotReposFileName))
	if err != nil {
		t.Fatalf("home folder has no REPOS.md: %v", err)
	}
	for _, want := range []string{"# Repos", "- `web` (default branch `main`)", "- `api` (default branch `main`)"} {
		if !strings.Contains(string(reposFile), want) {
			t.Errorf("REPOS.md missing %q:\n%s", want, reposFile)
		}
	}
	if strings.Contains(string(reposFile), f.web) || strings.Contains(string(reposFile), f.api) {
		t.Errorf("REPOS.md names a clone path:\n%s", reposFile)
	}

	prompt := start.SystemPrompt
	for _, want := range []string{"## Who You Are", "You are Sentry Fixer.", "When someone says hi or asks who you are", "Sentry Fixer",
		"## Your Repos", "`REPOS.md` in this folder is the source of truth for your repos.",
		"Read it again before you start any worker, and before you answer which repos you have.",
		"Anything earlier in this conversation about your repos may be out of date.", "Never edit `REPOS.md`.",
		"### Your repos when this session started (REPOS.md is always current)", strings.TrimSpace(string(reposFile)),
		"`ao spawn --name", "every repo listed in REPOS.md", "## How You Talk"} {
		if !strings.Contains(prompt, want) {
			t.Errorf("bot prompt missing %q:\n%s", want, prompt)
		}
	}
	if n := strings.Count(prompt, "- `web` (default branch `main`)"); n != 1 {
		t.Errorf("bot prompt lists the repos %d times, want once:\n%s", n, prompt)
	}
	for _, unwanted := range []string{f.web, f.api, "Keeping the User Oriented", "Orchestrator bot", "Orchestrator Bot", "## Focus",
		"--repo", "## Rules", "your rules", "the bot's rules"} {
		if strings.Contains(prompt, unwanted) {
			t.Errorf("bot prompt has %q:\n%s", unwanted, prompt)
		}
	}
}

// A worker always gets every one of the bot's repos, each a worktree on its
// own branch.
func TestBotWorkerGetsItsOwnBranchInEveryRepo(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)

	rec := f.st.sessions[worker.ID]
	if rec.BotID != "bot-1" || rec.BotRepoID != "" || rec.ParentSessionID != home.ID || rec.ProjectID != "" {
		t.Fatalf("worker record = bot %q repo %q parent %q project %q", rec.BotID, rec.BotRepoID, rec.ParentSessionID, rec.ProjectID)
	}
	branch := f.m.botWorkerBranch(worker.ID)
	folder := f.folder(worker.ID)
	if rec.Metadata.WorkspacePath != folder || rec.Metadata.Branch != branch {
		t.Fatalf("worker folder %q branch %q", rec.Metadata.WorkspacePath, rec.Metadata.Branch)
	}
	for _, name := range []string{"web", "api"} {
		if got := headOf(t, filepath.Join(folder, name)); got != branch {
			t.Fatalf("%s worktree is on %q, want %q", name, got, branch)
		}
	}
	start := f.chat.started[len(f.chat.started)-1]
	if start.Env["FROM_REPO"] != "1" || start.Env[sessionenv.EnvBotID] != "bot-1" {
		t.Fatalf("worker env = %v", start.Env)
	}
	for _, want := range []string{"## Bot Worker", "`web`, `api` repos", "Do not use `ao report`", "The bot reads your last message", "## How You Talk"} {
		if !strings.Contains(start.SystemPrompt, want) {
			t.Errorf("worker prompt missing %q:\n%s", want, start.SystemPrompt)
		}
	}
	for _, unwanted := range []string{"## Who You Are", "ao send", "REPOS.md", "the bot's rules"} {
		if strings.Contains(start.SystemPrompt, unwanted) {
			t.Errorf("worker prompt has %q:\n%s", unwanted, start.SystemPrompt)
		}
	}
	if _, err := os.Stat(filepath.Join(folder, domain.BotReposFileName)); !os.IsNotExist(err) {
		t.Errorf("worker folder has a REPOS.md: %v", err)
	}
	if got := f.chat.turns[len(f.chat.turns)-1]; !strings.Contains(got, "Fix the login crash") {
		t.Fatalf("opening prompt = %q", got)
	}
	// Every repo is recorded as the worker's, so restore probes all of them.
	if got := f.st.sessionRepos[worker.ID]; !slices.Equal(got, []domain.BotRepoID{"repo-web", "repo-api"}) {
		t.Fatalf("recorded repos = %v, want every repo", got)
	}

	// A repo added later reaches the next worker without anything named.
	f.st.repos["bot-1"] = append(f.st.repos["bot-1"], domain.BotRepo{ID: "repo-docs", BotID: "bot-1", Name: "docs", Path: newManagerGitRepo(t), DefaultBranch: "main"})
	next := f.spawnWorker(t, home)
	for _, name := range []string{"web", "api", "docs"} {
		if got := headOf(t, filepath.Join(f.folder(next.ID), name)); got != f.m.botWorkerBranch(next.ID) {
			t.Fatalf("next worker's %s worktree is on %q", name, got)
		}
	}
	if got := f.st.sessionRepos[next.ID]; !slices.Equal(got, []domain.BotRepoID{"repo-web", "repo-api", "repo-docs"}) {
		t.Fatalf("next worker's recorded repos = %v, want every repo", got)
	}
}

func TestBotSpawnRefusals(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)

	cases := []struct {
		name string
		cfg  ports.SpawnConfig
		want error
	}{
		{"bot with project", ports.SpawnConfig{Kind: domain.KindWorker, ProjectID: "mer", BotID: "bot-1"}, ErrBotSpawnInvalid},
		{"own branch", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: home.ID, Branch: "mine"}, ErrBotSpawnInvalid},
		{"orchestrator kind", ports.SpawnConfig{Kind: domain.KindOrchestrator, BotID: "bot-1"}, ErrBotSpawnInvalid},
		{"terminal", ports.SpawnConfig{Kind: domain.KindWorker, ParentSessionID: home.ID, RequestedMode: domain.SessionModeTUI}, ErrBotChatOnly},
		{"fork", ports.SpawnConfig{Kind: domain.KindWorker, Fork: &ports.SpawnFork{SourceSessionID: home.ID}}, ErrBotSessionUnsupported},
		{"unknown bot", ports.SpawnConfig{Kind: domain.KindBot, BotID: "nope"}, domain.ErrBotNotFound},
		{"project fork of a bot session", ports.SpawnConfig{Kind: domain.KindWorker, ProjectID: "mer", Fork: &ports.SpawnFork{SourceSessionID: home.ID}}, ErrBotSessionUnsupported},
		{"worker without a parent", ports.SpawnConfig{Kind: domain.KindWorker, BotID: "bot-1"}, ErrBotSpawnInvalid},
		{"another bot's parent", ports.SpawnConfig{Kind: domain.KindWorker, BotID: "bot-2", ParentSessionID: home.ID}, ErrBotSpawnInvalid},
	}
	before := len(f.st.sessions)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, _, err := f.m.Spawn(context.Background(), tc.cfg)
			if !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
		})
	}
	if len(f.st.sessions) != before {
		t.Fatalf("refused spawns left %d session rows", len(f.st.sessions)-before)
	}
}

func TestBotSpawnNeedsAnAgent(t *testing.T) {
	f := newBotFixture(t)
	bot := f.st.bots["bot-1"]
	bot.Settings.Orchestrator = domain.RoleOverride{}
	f.st.bots["bot-1"] = bot
	if _, _, _, err := f.m.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindBot, BotID: "bot-1"}); !errors.Is(err, ErrBotNeedsAgent) {
		t.Fatalf("err = %v, want ErrBotNeedsAgent", err)
	}
}

func TestBotWorkerKillRemovesItsFolderAndRestoreBringsItBack(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	branch := f.m.botWorkerBranch(worker.ID)
	runManagerGit(t, filepath.Join(folder, "web"), "-c", "user.email=a@b", "-c", "user.name=t", "commit", "--allow-empty", "-m", "work")

	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	if !f.st.sessions[worker.ID].IsTerminated {
		t.Fatal("worker not terminated")
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("worker folder still there after kill: %v", err)
	}
	// Committed work stays on the branch.
	runManagerGit(t, f.web, "rev-parse", "--verify", "refs/heads/"+branch)

	starts := len(f.chat.started)
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore worker: %v", err)
	}
	for _, name := range []string{"web", "api"} {
		if got := headOf(t, filepath.Join(folder, name)); got != branch {
			t.Fatalf("restored %s is on %q, want %q", name, got, branch)
		}
	}
	if len(f.chat.started) != starts+1 {
		t.Fatalf("restore started %d chats", len(f.chat.started)-starts)
	}
	resumed := f.chat.started[len(f.chat.started)-1]
	if resumed.ProviderConversationID == "" || resumed.WorkspacePath != folder || resumed.Env[sessionenv.EnvBotID] != "bot-1" {
		t.Fatalf("restore did not resume the conversation in the folder: %+v", resumed)
	}
	if f.st.sessions[worker.ID].IsTerminated {
		t.Fatal("restored worker still terminated")
	}
}

// A repo git cannot read while a worker is restored is not a repo the worker
// never worked in: restore fails and can be retried, instead of resuming the
// worker without it.
func TestBotWorkerRestoreRefusesAnUnreadableRepo(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	branch := f.m.botWorkerBranch(worker.ID)
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	away := f.web + ".away"
	if err := os.Rename(f.web, away); err != nil {
		t.Fatal(err)
	}

	starts := len(f.chat.started)
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); !errors.Is(err, ErrBotRepoUnavailable) {
		t.Fatalf("restore with an unreadable repo err = %v, want ErrBotRepoUnavailable", err)
	}
	if len(f.chat.started) != starts || !f.st.sessions[worker.ID].IsTerminated {
		t.Fatal("restore resumed the worker without its repo")
	}

	if err := os.Rename(away, f.web); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore once the repo is back: %v", err)
	}
	if got := headOf(t, filepath.Join(folder, "web")); got != branch {
		t.Fatalf("restored web is on %q, want %q", got, branch)
	}
}

// Restore probes only the repos a worker may have used: a worker started
// while its bot had one repo restores while a repo added later cannot be read.
func TestBotSingleRepoWorkerRestoreIgnoresAnUnrelatedUnreadableRepo(t *testing.T) {
	f := newBotFixture(t)
	all := f.st.repos["bot-1"]
	f.st.repos["bot-1"] = all[:1]
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	if got := f.st.sessions[worker.ID].BotRepoID; got != "repo-web" {
		t.Fatalf("single-repo worker repo = %q, want repo-web", got)
	}
	f.st.repos["bot-1"] = all
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	away := f.api + ".away"
	if err := os.Rename(f.api, away); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Rename(away, f.api) })
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore with an unrelated repo unreadable: %v", err)
	}
	if got, want := headOf(t, filepath.Join(f.folder(worker.ID), "web")), f.m.botWorkerBranch(worker.ID); got != want {
		t.Fatalf("restored web is on %q, want %q", got, want)
	}
}

// A multi-repo worker probes only the repos it was started on: a third repo
// of the bot that cannot be read does not block its restore.
func TestBotMultiRepoWorkerRestoreIgnoresAnUnrelatedUnreadableRepo(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	f.st.repos["bot-1"] = append(f.st.repos["bot-1"], domain.BotRepo{
		ID: "repo-docs", BotID: "bot-1", Name: "docs", Path: filepath.Join(t.TempDir(), "gone"), DefaultBranch: "main",
	})
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore with an unrelated repo unreadable: %v", err)
	}
	branch := f.m.botWorkerBranch(worker.ID)
	for _, name := range []string{"web", "api"} {
		if got := headOf(t, filepath.Join(f.folder(worker.ID), name)); got != branch {
			t.Fatalf("restored %s is on %q, want %q", name, got, branch)
		}
	}
}

// A worker whose repos were all removed from the bot probes none of the
// bot's other repos: one that cannot be read does not block its restore.
func TestBotWorkerWithAllReposRemovedRestoresWithoutProbingOthers(t *testing.T) {
	f := newBotFixture(t)
	// The worker starts while web is the bot's only repo, so web is all it
	// works in.
	f.st.repos["bot-1"] = f.st.repos["bot-1"][:1]
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	f.st.repos["bot-1"] = []domain.BotRepo{
		{ID: "repo-api", BotID: "bot-1", Name: "api", Path: f.api, DefaultBranch: "main"},
		{ID: "repo-docs", BotID: "bot-1", Name: "docs", Path: filepath.Join(t.TempDir(), "gone"), DefaultBranch: "main"},
	}
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore after its repo was removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.folder(worker.ID), "api")); !os.IsNotExist(err) {
		t.Fatalf("restore placed a repo the worker never used: %v", err)
	}
}

// Restore rebuilds a worker's repos in the order they had at spawn (the
// bot's repo order then), not the bot's order now, so a setup env key two
// repos share keeps its value.
func TestBotWorkerRestoreKeepsSpawnRepoOrder(t *testing.T) {
	f := newBotFixture(t)
	f.st.repos["bot-1"][1].Setup.Env = map[string]string{"FROM_REPO": "2"}
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	if got := f.chat.started[len(f.chat.started)-1].Env["FROM_REPO"]; got != "2" {
		t.Fatalf("spawn FROM_REPO = %q, want api's 2 (last in bot order)", got)
	}
	if got := f.st.sessionRepos[worker.ID]; !slices.Equal(got, []domain.BotRepoID{"repo-web", "repo-api"}) {
		t.Fatalf("recorded repos = %v, want bot repo order", got)
	}
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	repos := f.st.repos["bot-1"]
	f.st.repos["bot-1"] = []domain.BotRepo{repos[1], repos[0]}
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore: %v", err)
	}
	if got := f.chat.started[len(f.chat.started)-1].Env["FROM_REPO"]; got != "2" {
		t.Fatalf("restore FROM_REPO = %q, want 2 as at spawn", got)
	}
}

// A strict home sync refuses when the copy of a removed repo cannot be
// dropped (it has local changes), so the bot never reads it as its own.
func TestBotHomeSyncRefusesAStaleCopyItCannotRemove(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	stale := filepath.Join(f.folder(home.ID), "api")
	if err := os.WriteFile(filepath.Join(stale, "local.txt"), []byte("edit"), 0o644); err != nil {
		t.Fatal(err)
	}
	repos := f.st.repos["bot-1"]
	var kept []domain.BotRepo
	for _, repo := range repos {
		if repo.Name != "api" {
			kept = append(kept, repo)
		}
	}
	f.st.repos["bot-1"] = kept
	if err := f.m.SyncBotHome(context.Background(), home.ID); err == nil {
		t.Fatal("sync succeeded with a removed repo's copy still in the folder")
	}
	if _, err := os.Stat(filepath.Join(stale, "local.txt")); err != nil {
		t.Fatalf("local changes in the stale copy lost: %v", err)
	}
}

func TestBotWorkerKillKeepsUncommittedWork(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	wip := filepath.Join(f.folder(worker.ID), "web", "wip.txt")
	if err := os.WriteFile(wip, []byte("wip"), 0o644); err != nil {
		t.Fatal(err)
	}
	freed, err := f.m.Kill(context.Background(), worker.ID)
	if err != nil || freed {
		t.Fatalf("kill dirty worker: freed %v err %v", freed, err)
	}
	if !f.st.sessions[worker.ID].IsTerminated {
		t.Fatal("dirty worker not terminated")
	}
	if _, err := os.Stat(wip); err != nil {
		t.Fatalf("uncommitted work lost: %v", err)
	}
}

func TestBotHomeKillKeepsItsCopiesUntilTheBotGoes(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	if _, err := f.m.Kill(context.Background(), home.ID); err != nil {
		t.Fatalf("kill home: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.folder(home.ID), "web")); err != nil {
		t.Fatalf("home copies removed on kill: %v", err)
	}
	runManagerGit(t, f.web, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "--allow-empty", "-m", "newer")
	if _, err := f.m.RestoreWithMode(context.Background(), home.ID); err != nil {
		t.Fatalf("restore home: %v", err)
	}
	want := strings.TrimSpace(runManagerGit(t, f.web, "rev-parse", "main"))
	if got := strings.TrimSpace(runManagerGit(t, filepath.Join(f.folder(home.ID), "web"), "rev-parse", "HEAD")); got != want {
		t.Fatalf("restored home copy at %s, want the default branch at %s", got, want)
	}
}

// REPOS.md follows the bot's repos: every sync rewrites it, replacing any
// edit the agent made; a stopped home session's file is rewritten too, and so
// is it on restore. Deleting the bot removes it without calling the home
// folder dirty.
func TestBotReposFileFollowsTheRepos(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	folder := f.folder(home.ID)
	path := filepath.Join(folder, domain.BotReposFileName)
	all := f.st.repos["bot-1"]

	if err := os.WriteFile(path, []byte("- `secrets`\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	f.st.repos["bot-1"] = all[:1]
	if err := f.m.SyncBotHome(ctx, home.ID); err != nil {
		t.Fatalf("sync after removing a repo: %v", err)
	}
	if got := readReposFile(t, folder); !strings.Contains(got, "- `web`") || strings.Contains(got, "`api`") || strings.Contains(got, "secrets") {
		t.Fatalf("REPOS.md after removing api = %q", got)
	}

	if _, err := f.m.Kill(ctx, home.ID); err != nil {
		t.Fatalf("kill home: %v", err)
	}
	f.st.repos["bot-1"] = all
	if err := f.m.SyncBotHome(ctx, home.ID); err != nil {
		t.Fatalf("sync a stopped home: %v", err)
	}
	if got := readReposFile(t, folder); !strings.Contains(got, "- `web`") || !strings.Contains(got, "- `api`") {
		t.Fatalf("stopped home's REPOS.md after adding api = %q", got)
	}
	if _, err := os.Stat(filepath.Join(folder, "api")); !os.IsNotExist(err) {
		t.Fatalf("a stopped home got a repo copy: %v", err)
	}

	f.st.repos["bot-1"] = all[1:]
	if _, err := f.m.RestoreWithMode(ctx, home.ID); err != nil {
		t.Fatalf("restore home: %v", err)
	}
	if got := readReposFile(t, folder); strings.Contains(got, "`web`") || !strings.Contains(got, "- `api`") {
		t.Fatalf("restored home's REPOS.md = %q", got)
	}
	if prompt := f.chat.started[len(f.chat.started)-1].SystemPrompt; !strings.Contains(prompt, strings.TrimSpace(readReposFile(t, folder))) {
		t.Fatalf("restored home prompt does not carry REPOS.md as it is now:\n%s", prompt)
	}

	if _, err := f.m.Kill(ctx, home.ID); err != nil {
		t.Fatalf("kill home: %v", err)
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.dataDir, domain.BotsDirName, "bot-1")); !os.IsNotExist(err) {
		t.Fatalf("bot folder kept after delete; REPOS.md counted as the agent's? %v", err)
	}
}

func TestBotSessionsRefuseTerminalsAndSwitches(t *testing.T) {
	f := newBotFixture(t)
	if _, _, _, err := f.m.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindBot, BotID: "bot-1", RequestedMode: domain.SessionModeTUI}); !errors.Is(err, ErrBotChatOnly) {
		t.Fatalf("terminal home spawn err = %v, want ErrBotChatOnly", err)
	}
	home := f.spawnHome(t)
	if _, err := f.m.StartInterfaceTransition(context.Background(), home.ID, domain.SessionModeTUI,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict); !errors.Is(err, ErrBotChatOnly) {
		t.Fatalf("switching a bot session to a terminal: err = %v, want ErrBotChatOnly", err)
	}
	if got := f.st.sessions[home.ID].Mode; domain.NormalizeSessionMode(got) != domain.SessionModeChat {
		t.Fatalf("home mode after refused switch = %q", got)
	}

	// No fallback to a terminal when Chat is unavailable: the spawn fails.
	noChat := newBotFixture(t)
	noChat.m.chat = nil
	if _, _, _, err := noChat.m.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindBot, BotID: "bot-1"}); err == nil {
		t.Fatal("home spawn without Chat succeeded")
	}
	if noChat.rt.created != 0 {
		t.Fatalf("home spawn without Chat started %d terminals", noChat.rt.created)
	}
}

func TestBotSessionRuntimeEnvCarriesTheBot(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	env, err := f.m.SessionRuntimeEnv(context.Background(), f.st.sessions[home.ID])
	if err != nil {
		t.Fatal(err)
	}
	if env[sessionenv.EnvBotID] != "bot-1" || env["FROM_REPO"] != "1" {
		t.Fatalf("runtime env = %v", env)
	}
}

func TestBotHomeIsNeverHibernatedForIdling(t *testing.T) {
	idle := domain.SessionRecord{
		Kind: domain.KindBot, Mode: domain.SessionModeChat, ProvisionState: domain.SessionProvisionReady,
		Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: time.Now()},
		Metadata: domain.SessionMetadata{ProviderConversationID: "conv"},
	}
	if idle.EligibleForChatHibernation() {
		t.Fatal("an idle bot home session is eligible for hibernation")
	}
	idle.Kind = domain.KindWorker
	if !idle.EligibleForChatHibernation() {
		t.Fatal("fixture is not otherwise eligible; the check above proves nothing")
	}
}

// A home copy follows its repo when the bot points the name at another clone,
// whether the home is running (sync) or stopped (restore), and copies of
// removed repos go.
func TestBotHomeFollowsReposRepointedOrRemoved(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	folder := f.folder(home.ID)
	commonDir := func(dir string) string {
		return filepath.Clean(strings.TrimSpace(runManagerGit(t, dir, "rev-parse", "--path-format=absolute", "--git-common-dir")))
	}

	other := newManagerGitRepo(t)
	repos := f.st.repos["bot-1"]
	repos[0].Path = other
	f.st.repos["bot-1"] = repos
	if err := f.m.SyncBotHome(context.Background(), home.ID); err != nil {
		t.Fatalf("sync after repointing web: %v", err)
	}
	if got, want := commonDir(filepath.Join(folder, "web")), filepath.Join(other, ".git"); !samePathString(got, want) {
		t.Fatalf("web copy belongs to %s, want %s", got, want)
	}

	if _, err := f.m.Kill(context.Background(), home.ID); err != nil {
		t.Fatalf("kill home: %v", err)
	}
	repos[0].Path = f.web
	f.st.repos["bot-1"] = repos[:1]
	if _, err := f.m.RestoreWithMode(context.Background(), home.ID); err != nil {
		t.Fatalf("restore home after repos changed while stopped: %v", err)
	}
	if got, want := commonDir(filepath.Join(folder, "web")), filepath.Join(f.web, ".git"); !samePathString(got, want) {
		t.Fatalf("restored web copy belongs to %s, want %s", got, want)
	}
	if _, err := os.Stat(filepath.Join(folder, "api")); !os.IsNotExist(err) {
		t.Fatalf("copy of removed repo api still there: %v", err)
	}
}

// A worker restored after a clean kill gets its repo's setup again: links and
// post-create commands run in the worktrees made anew.
func TestBotWorkerRestoreRedoesRepoSetup(t *testing.T) {
	f := newBotFixture(t)
	if err := os.WriteFile(filepath.Join(f.web, ".gitignore"), []byte(".env\n.setup-ran\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, f.web, "add", ".gitignore")
	runManagerGit(t, f.web, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-m", "ignore")
	if err := os.WriteFile(filepath.Join(f.web, ".env"), []byte("SECRET=1"), 0o644); err != nil {
		t.Fatal(err)
	}
	repos := f.st.repos["bot-1"]
	repos[0].Setup.Symlinks = []string{".env"}
	repos[0].Setup.PostCreate = []string{"touch .setup-ran"}
	f.st.repos["bot-1"] = repos

	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	dir := filepath.Join(f.folder(worker.ID), "web")
	check := func(when string) {
		t.Helper()
		if _, err := os.Lstat(filepath.Join(dir, ".env")); err != nil {
			t.Fatalf("%s: .env link missing: %v", when, err)
		}
		if _, err := os.Stat(filepath.Join(dir, ".setup-ran")); err != nil {
			t.Fatalf("%s: post-create did not run: %v", when, err)
		}
	}
	check("after spawn")
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("clean worker's worktree still there after kill: %v", err)
	}
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore worker: %v", err)
	}
	check("after restore")
}

// A setup step that fails on restore is run again by the next restore: the
// worktree it was owed to is already there by then.
func TestBotWorkerRestoreRetriesFailedSetup(t *testing.T) {
	f := newBotFixture(t)
	if err := os.WriteFile(filepath.Join(f.web, ".gitignore"), []byte(".setup-ran\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, f.web, "add", ".gitignore")
	runManagerGit(t, f.web, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-m", "ignore")
	gate := filepath.Join(t.TempDir(), "allow-setup")
	repos := f.st.repos["bot-1"]
	repos[0].Setup.PostCreate = []string{"test -f " + gate + " && touch .setup-ran"}
	f.st.repos["bot-1"] = repos

	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	dir := filepath.Join(f.folder(worker.ID), "web")
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}

	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err == nil {
		t.Fatal("restore with a failing setup step succeeded")
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("worktree not there after the failed restore: %v", err)
	}
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("second restore: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".setup-ran")); err != nil {
		t.Fatalf("setup not retried on the second restore: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.folder(worker.ID), ".setup-pending-web")); !os.IsNotExist(err) {
		t.Fatalf("setup marker left after setup succeeded: %v", err)
	}
}

// Deleting a bot treats its workers as archiving does: a worker with
// uncommitted changes keeps its folder, and session cleanup removes it later,
// once it is clean, even with the bot gone.
func TestBotDeleteKeepsADirtyWorkerForLaterCleanup(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	wip := filepath.Join(folder, "web", "wip.txt")
	if err := os.WriteFile(wip, []byte("wip"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, id := range []domain.SessionID{home.ID, worker.ID} {
		if _, err := f.m.Kill(ctx, id); err != nil {
			t.Fatalf("kill %s: %v", id, err)
		}
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	if _, err := os.Stat(wip); err != nil {
		t.Fatalf("uncommitted work lost on bot delete: %v", err)
	}
	if _, err := os.Stat(f.folder(home.ID)); !os.IsNotExist(err) {
		t.Fatalf("home folder kept: %v", err)
	}

	// The bot row is gone and the session's link cleared, as the store does.
	delete(f.st.bots, "bot-1")
	rec := f.st.sessions[worker.ID]
	rec.BotID = ""
	f.st.sessions[worker.ID] = rec
	if !f.m.isBotSession(rec) {
		t.Fatal("a deleted bot's worker is no longer handled as a bot session")
	}
	if err := os.Remove(wip); err != nil {
		t.Fatal(err)
	}
	if _, refusal := f.m.cleanupBotOne(ctx, rec); refusal.refused() {
		t.Fatalf("cleanup of the clean worker refused: %+v", refusal)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("worker folder still there after cleanup: %v", err)
	}
}

// A home copy with uncommitted changes kept by a bot delete is recorded as
// preserved, so session cleanup retries it instead of skipping the home
// session as settled.
func TestBotDeleteRecordsAKeptHomeFolderForCleanup(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	if _, err := f.m.Kill(ctx, home.ID); err != nil {
		t.Fatalf("kill home: %v", err)
	}
	if err := os.WriteFile(filepath.Join(f.folder(home.ID), "web", "notes.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.folder(home.ID), "web", "notes.txt")); err != nil {
		t.Fatalf("home copy edit lost: %v", err)
	}
	if facts, ok := cleanupFacts(t, f.st.fakeStore, home.ID); !ok || facts.WorkspaceDisposition != domain.DispositionPreservedDirty {
		t.Fatalf("kept home folder recorded as %+v (found %v), want preserved dirty", facts, ok)
	}
}

// Every worker worktree a failed restore made still owes its setup, so the
// next restore runs it.
func TestBotWorkerRestoreFailingPartwayStillOwesSetup(t *testing.T) {
	f := newBotFixture(t)
	if err := os.WriteFile(filepath.Join(f.web, ".gitignore"), []byte(".setup-ran\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runManagerGit(t, f.web, "add", ".gitignore")
	runManagerGit(t, f.web, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-m", "ignore")
	repos := f.st.repos["bot-1"]
	repos[0].Setup.PostCreate = []string{"touch .setup-ran"}
	f.st.repos["bot-1"] = repos

	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	// A folder in api's way makes the restore fail after web's worktree is made.
	if err := os.MkdirAll(filepath.Join(folder, "api"), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err == nil {
		t.Fatal("restore with a folder in the way succeeded")
	}
	if _, err := os.Stat(filepath.Join(folder, ".setup-pending-web")); err != nil {
		t.Fatalf("web's worktree made by the failed restore is not marked: %v", err)
	}
	if err := os.Remove(filepath.Join(folder, "api")); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("second restore: %v", err)
	}
	if _, err := os.Stat(filepath.Join(folder, "web", ".setup-ran")); err != nil {
		t.Fatalf("web's setup not run by the second restore: %v", err)
	}
}

// The worker's agent works in its session folder, so a file or a repo it made
// at the folder's top level keeps the folder on kill and on bot delete, like
// uncommitted changes do.
func TestBotTeardownKeepsTheAgentsWorkAtTheFolderRoot(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	notes := filepath.Join(folder, "notes.md")
	if err := os.WriteFile(notes, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	scratch := filepath.Join(folder, "scratch")
	if err := os.MkdirAll(scratch, 0o750); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "-C", scratch, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}

	if _, err := f.m.Kill(ctx, worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	for _, path := range []string{notes, filepath.Join(scratch, ".git"), filepath.Join(folder, "web")} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("kill removed %s: %v", path, err)
		}
	}
	if facts, ok := cleanupFacts(t, f.st.fakeStore, worker.ID); !ok || facts.WorkspaceDisposition != domain.DispositionPreservedDirty {
		t.Fatalf("worker cleanup facts = %+v (found %v), want preserved dirty", facts, ok)
	}

	if _, err := f.m.Kill(ctx, home.ID); err != nil {
		t.Fatalf("kill home: %v", err)
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	for _, path := range []string{notes, filepath.Join(scratch, ".git")} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("bot delete removed %s: %v", path, err)
		}
	}
	if _, err := os.Stat(f.folder(home.ID)); !os.IsNotExist(err) {
		t.Fatalf("home folder kept: %v", err)
	}
}

// A bot session on an agent whose only permission mode is its default gets
// that mode, not AO's Auto, unless permissions were chosen.
func TestBotSpawnKeepsADefaultOnlyAgentsPermissionMode(t *testing.T) {
	f := newBotFixture(t)
	f.chat.permissionModes = []ports.PermissionMode{ports.PermissionModeDefault}
	got, err := f.m.botAgentConfig(context.Background(), ports.SpawnConfig{Harness: domain.HarnessClaudeCode}, domain.RoleOverride{})
	if err != nil || got.Permissions != ports.PermissionModeDefault {
		t.Fatalf("implicit permissions = %q, %v; want default", got.Permissions, err)
	}
	got, err = f.m.botAgentConfig(context.Background(), ports.SpawnConfig{Harness: domain.HarnessClaudeCode,
		AgentConfig: ports.AgentConfig{Permissions: ports.PermissionModeAuto}}, domain.RoleOverride{})
	if err != nil || got.Permissions != ports.PermissionModeAuto {
		t.Fatalf("chosen permissions = %q, %v; want auto kept", got.Permissions, err)
	}
}

// A bot Chat start skips the saved-catalog check, so an inherited OpenCode
// effort may not be one the model offers: it is cleared, while an explicit
// request still reaches the driver.
func TestBotSpawnClearsInheritedOpenCodeEffort(t *testing.T) {
	f := newBotFixture(t)
	got, err := f.m.botAgentConfig(context.Background(), ports.SpawnConfig{Harness: domain.HarnessOpenCodeV2},
		domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "high"}})
	if err != nil || got.Effort != "" {
		t.Fatalf("inherited effort = %q, %v; want cleared", got.Effort, err)
	}
	got, err = f.m.botAgentConfig(context.Background(), ports.SpawnConfig{Harness: domain.HarnessOpenCodeV2,
		AgentConfig: ports.AgentConfig{Effort: "high"}, EffortOverride: true}, domain.RoleOverride{})
	if err != nil || got.Effort != "high" {
		t.Fatalf("explicit effort = %q, %v; want high kept", got.Effort, err)
	}
}

// A bot Chat start skips the saved-catalog check, so an inherited OpenCode
// effort it cannot confirm is cleared; an explicit request keeps it.
func TestBotAgentConfigClearsInheritedOpenCodeEffort(t *testing.T) {
	f := newBotFixture(t)
	got, err := f.m.botAgentConfig(context.Background(), ports.SpawnConfig{Harness: domain.HarnessOpenCodeV2},
		domain.RoleOverride{AgentConfig: domain.AgentConfig{Effort: "high"}})
	if err != nil || got.Effort != "" {
		t.Fatalf("inherited effort = %q, %v; want cleared", got.Effort, err)
	}
	got, err = f.m.botAgentConfig(context.Background(), ports.SpawnConfig{
		Harness: domain.HarnessOpenCodeV2, EffortOverride: true,
		AgentConfig: ports.AgentConfig{Effort: "high"},
	}, domain.RoleOverride{})
	if err != nil || got.Effort != "high" {
		t.Fatalf("requested effort = %q, %v; want high kept", got.Effort, err)
	}
}

// A worker whose repo cleanup step failed at kill keeps its folder, and a bot
// delete runs the step again instead of removing the folder without it.
func TestBotDeleteRerunsAFailedCleanupStep(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	block := filepath.Join(t.TempDir(), "block")
	if err := os.WriteFile(block, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	ran := filepath.Join(t.TempDir(), "ran")
	f.st.repos["bot-1"][0].Setup.PreRemove = []string{"test ! -e '" + block + "' && touch '" + ran + "'"}
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	for _, id := range []domain.SessionID{home.ID, worker.ID} {
		if _, err := f.m.Kill(ctx, id); err != nil {
			t.Fatalf("kill %s: %v", id, err)
		}
	}
	if _, err := os.Stat(folder); err != nil {
		t.Fatalf("worker folder removed although its cleanup step failed: %v", err)
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	if _, err := os.Stat(filepath.Join(folder, "web")); err != nil {
		t.Fatalf("bot delete removed a folder whose cleanup step still fails: %v", err)
	}
	if _, err := os.Stat(f.folder(home.ID)); !os.IsNotExist(err) {
		t.Fatalf("home folder kept: %v", err)
	}

	if err := os.Remove(block); err != nil {
		t.Fatal(err)
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders again: %v", err)
	}
	if _, err := os.Stat(ran); err != nil {
		t.Fatalf("cleanup step did not run before removal: %v", err)
	}
	if _, err := os.Stat(filepath.Dir(folder)); !os.IsNotExist(err) {
		t.Fatalf("bot folder still there: %v", err)
	}
}

// A worker's folder is kept when its bot cannot be read, since its repos'
// cleanup steps could not run; only a deleted bot's folder goes without them.
func TestBotCleanupKeepsTheFolderWhenTheBotCannotBeRead(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	rec := f.st.sessions[worker.ID]
	f.st.getBotErr = errors.New("database is locked")
	if _, refusal := f.m.cleanupBotOne(ctx, rec); refusal != refusedTeardownFailed {
		t.Fatalf("refusal = %+v, want teardown failed", refusal)
	}
	if _, err := os.Stat(f.folder(worker.ID)); err != nil {
		t.Fatalf("folder removed: %v", err)
	}
	f.st.getBotErr = nil
	delete(f.st.bots, "bot-1")
	if _, refusal := f.m.cleanupBotOne(ctx, rec); refusal.refused() {
		t.Fatalf("cleanup of a deleted bot's worker refused: %+v", refusal)
	}
}

// A home copy that cannot be moved to its default branch fails a sync, so the
// bot is not invoked against stale code, but does not stop the home session
// from starting.
func TestBotHomeSyncFailsWhenACopyCannotRefresh(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	notes := filepath.Join(f.folder(home.ID), "web", "notes.txt")
	if err := os.WriteFile(notes, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := f.m.SyncBotHome(ctx, home.ID); err == nil {
		t.Fatal("sync succeeded although a copy could not be refreshed")
	}
	if _, err := f.m.placeBotSession(ctx, f.st.sessions[home.ID], false); err != nil {
		t.Fatalf("placing the home to start it failed on a stale copy: %v", err)
	}
	if _, err := os.Stat(notes); err != nil {
		t.Fatalf("local edit lost: %v", err)
	}
}

// A worker folder kept when its bot is deleted still runs its repos' cleanup
// steps when it is cleaned up later, although the bot is gone by then.
func TestBotCleanupStepsOutliveTheDeletedBot(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	block := filepath.Join(t.TempDir(), "block")
	if err := os.WriteFile(block, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	ran := filepath.Join(t.TempDir(), "ran")
	f.st.repos["bot-1"][0].Setup.PreRemove = []string{"test ! -e '" + block + "' && touch '" + ran + "'"}
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	for _, id := range []domain.SessionID{home.ID, worker.ID} {
		if _, err := f.m.Kill(ctx, id); err != nil {
			t.Fatalf("kill %s: %v", id, err)
		}
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	if _, err := os.Stat(folder); err != nil {
		t.Fatalf("worker folder with a failing step not kept: %v", err)
	}

	// The bot row is deleted and the session's link cleared, as the store does.
	delete(f.st.bots, "bot-1")
	delete(f.st.repos, "bot-1")
	rec := f.st.sessions[worker.ID]
	rec.BotID = ""
	f.st.sessions[worker.ID] = rec

	if _, refusal := f.m.cleanupBotOne(ctx, rec); !refusal.refused() {
		t.Fatal("cleanup went ahead although the saved step still fails")
	}
	if err := os.Remove(block); err != nil {
		t.Fatal(err)
	}
	if _, refusal := f.m.cleanupBotOne(ctx, rec); refusal.refused() {
		t.Fatalf("cleanup refused once the step passes: %+v", refusal)
	}
	if _, err := os.Stat(ran); err != nil {
		t.Fatalf("saved cleanup step did not run: %v", err)
	}
	if _, err := os.Stat(filepath.Dir(folder)); !os.IsNotExist(err) {
		t.Fatalf("deleted bot's folder still there: %v", err)
	}
}

// A worker folder replaced by a symlink is refused before restore writes
// anything, so no setup marker lands outside the bots folder.
func TestBotRestoreRefusesASymlinkedFolderBeforeWriting(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	if _, err := f.m.Kill(ctx, worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	folder := f.folder(worker.ID)
	if err := os.RemoveAll(folder); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, folder); err != nil {
		t.Fatal(err)
	}
	if _, err := f.m.placeBotSession(ctx, f.st.sessions[worker.ID], false); err == nil {
		t.Fatal("placed a worker through a symlinked folder")
	}
	entries, err := os.ReadDir(outside)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("restore wrote outside the bots folder: %v", entries)
	}
}

// If a kept folder's cleanup steps cannot be saved, the bot delete stops
// before the bot row goes, so it can be retried without losing them.
func TestBotDeleteStopsWhenCleanupStepsCannotBeSaved(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	f.st.repos["bot-1"][0].Setup.PreRemove = []string{"false"}
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	for _, id := range []domain.SessionID{home.ID, worker.ID} {
		if _, err := f.m.Kill(ctx, id); err != nil {
			t.Fatalf("kill %s: %v", id, err)
		}
	}
	// A read-only bot folder makes saving the steps beside the folder fail.
	botDir := filepath.Dir(f.folder(worker.ID))
	if err := os.Chmod(botDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(botDir, 0o750) })
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err == nil {
		t.Fatal("bot delete went on although the kept folder's cleanup steps were not saved")
	}
	if _, err := os.Stat(f.folder(worker.ID)); err != nil {
		t.Fatalf("worker folder removed: %v", err)
	}
}

func TestBotHomeGreetingNamesRole(t *testing.T) {
	for _, bot := range []domain.Bot{
		{Name: "Ship"},
		{Name: "Ship", Settings: domain.BotSettings{Role: domain.BotRoleOrchestrator}},
	} {
		home := botHomeTemplate(botPromptContext{Bot: bot, Home: true})
		for _, want := range []string{
			"You are Ship.",
			"say you are Ship, then your role from Your Role",
			"ask you anything about your repos or give you a task",
		} {
			if !strings.Contains(home, want) {
				t.Errorf("home prompt missing %q:\n%s", want, home)
			}
		}
		for _, unwanted := range []string{"Orchestrator bot", "## Orchestrator Bot", "focus"} {
			if strings.Contains(home, unwanted) {
				t.Errorf("home prompt has %q:\n%s", unwanted, home)
			}
		}
	}
}

// Every bot's home prompt is the Orchestrator template, whatever role an
// earlier daemon stored. It keeps the shared base (who it is, where its repos
// are listed, how it talks) and has none of the removed roles, the old Focus
// block, an objective or rules.
func TestBotRolePromptVariants(t *testing.T) {
	base := []string{"## Who You Are", "your role from Your Role", "## Your Repos", "`REPOS.md` in this folder is the source of truth", "- `web`", "## How You Talk"}
	cases := []struct {
		name     string
		settings domain.BotSettings
		want     []string
		unwanted []string
	}{
		{
			name:     "orchestrator",
			settings: domain.BotSettings{Role: domain.BotRoleOrchestrator},
			want: []string{
				"## Your Role: Orchestrator",
				"You are the human-facing orchestrator for your repos (listed in REPOS.md).",
				"Keep the work on your repos moving",
				"## Operating Rules", "Never ever make code changes directly in the orchestrator session.",
				"## Core Commands", "- `ao session ls --mine` - list the sessions you started",
				"`ao spawn --name \"<short title>\" --prompt \"<clear worker task>\"`", "in every repo listed in REPOS.md",
				"`ao session interrupt <session-id>`", "`ao review trigger <worker-session-id>`",
				"## Coordination Workflow", "1. Inspect current state with `ao session ls --mine`.",
				"## Review and CI Workflow", "supported by the repo's own agent rules",
				"read-only copy of each repo in REPOS.md", "self-contained prompt", "Workers cannot report to you yet", "`ao session get <session-id> --transcript 20`",
				"`ao session claim-pr <worker-session-id> <pr-ref>`", "add `--claim-pr <pr-url>` to `ao spawn`",
			},
			unwanted: []string{"ao status", "--project", "--issue", "ao://sessions", "## In-App Session Links", "Link the worker's original deliverable", "## How You Work", "Quick tasks", "Reports since your previous turn", "--repo", "your rules"},
		},
		{
			name:     "unset",
			settings: domain.BotSettings{},
			want:     []string{"## Your Role: Orchestrator", "## Operating Rules"},
			unwanted: []string{"No role is set", "Quick tasks", "in their own words", "## How You Work"},
		},
		{
			name:     "legacy quick",
			settings: domain.BotSettings{Role: domain.BotRole("quick")},
			want:     []string{"## Your Role: Orchestrator", "## Operating Rules"},
			unwanted: []string{"No role is set", "Quick tasks", "in their own words", "## How You Work"},
		},
		{
			name:     "legacy custom",
			settings: domain.BotSettings{Role: domain.BotRole("custom")},
			want:     []string{"## Your Role: Orchestrator", "## Operating Rules"},
			unwanted: []string{"No role is set", "Quick tasks", "in their own words", "## How You Work"},
		},
		{
			name:     "legacy specialist",
			settings: domain.BotSettings{Role: domain.BotRole("specialist")},
			want:     []string{"## Your Role: Orchestrator", "## Operating Rules"},
			unwanted: []string{"No role is set", "Quick tasks", "in their own words", "## How You Work"},
		},
		{
			name:     "session limit",
			settings: domain.BotSettings{Role: domain.BotRoleOrchestrator, AskBeforeSessions: 3},
			want:     []string{"## Session Limit\nAsk the user before starting more than 3 sessions for one request."},
		},
	}
	for _, tc := range cases {
		c := botPromptContext{Bot: domain.Bot{Name: "Ship", Settings: tc.settings}, ReposFile: botReposFileText([]SourceRepo{{Repo: botrepos.Repo{Name: "web"}}})}
		home := buildBotSystemPromptText(domain.KindBot, c, "", nil)
		for _, want := range append(append([]string{}, base...), tc.want...) {
			if !strings.Contains(home, want) {
				t.Errorf("%s: home prompt missing %q:\n%s", tc.name, want, home)
			}
		}
		for _, unwanted := range append([]string{"## Focus", "Specialist", "specialist", "## Rules"}, tc.unwanted...) {
			if strings.Contains(home, unwanted) {
				t.Errorf("%s: home prompt has %q:\n%s", tc.name, unwanted, home)
			}
		}
		worker := buildBotSystemPromptText(domain.KindWorker, botPromptContext{Bot: c.Bot, Worked: []string{"web"}}, "", nil)
		if strings.Contains(worker, "## Your Role") || strings.Contains(worker, "## Operating Rules") {
			t.Errorf("%s: worker prompt has the role section:\n%s", tc.name, worker)
		}
	}
}

// The bot Orchestrator and the project orchestrator share their text: every
// shared command and rule line reads the same in both.
func TestBotOrchestratorSharesTheProjectOrchestratorText(t *testing.T) {
	project := orchestratorSystemPrompt(promptProject{ID: "proj-1", Name: "Proj", Repo: "org/repo"})
	bot := botOrchestratorRole()
	shared := append(append(append([]string{}, orchestratorInspectCommands...), orchestratorSpawnRules...), orchestratorControlCommands...)
	shared = append(shared,
		"- For every implementation, fix, test, or PR update task, always spawn or redirect a worker session; do not perform the task in the orchestrator session.",
		"- If a worker is stuck, first use `ao session interrupt <session-id>`",
		"6. Route CI failures and review comments back to the responsible worker.",
		"- An Orchestrator review approval is internal.",
	)
	for _, line := range shared {
		if !strings.Contains(project, line) || !strings.Contains(bot, line) {
			t.Errorf("line not shared by both prompts: %q", line)
		}
	}
	for _, projectOnly := range []string{"`ao status`", "`ao session claim-pr", "## In-App Session Links", "--no-takeover --review"} {
		if !strings.Contains(project, projectOnly) {
			t.Errorf("project orchestrator lost %q", projectOnly)
		}
	}
}

func (f *botFixture) spawnHomeAsync(t *testing.T) domain.SessionRecord {
	t.Helper()
	home, _, _, err := f.m.Spawn(context.Background(), ports.SpawnConfig{Kind: domain.KindBot, BotID: "bot-1", DisplayName: "Sentry Fixer", DisplayNameExplicit: true, Async: true})
	if err != nil {
		t.Fatalf("spawn home: %v", err)
	}
	return home
}

// A bot is created as soon as its home session exists: the agent starts in
// the background and the session shows as starting until it is up.
func TestBotHomeAsyncReturnsBeforeItsAgentStarts(t *testing.T) {
	f := newBotFixture(t)
	deferred := deferredBackground(f.m)
	home := f.spawnHomeAsync(t)
	if home.ProvisionState != domain.SessionProvisionProvisioning {
		t.Fatalf("returned state = %q, want provisioning", home.ProvisionState)
	}
	if len(f.chat.started) != 0 || len(*deferred) != 1 {
		t.Fatalf("agent started before the spawn returned (started %d, background %d)", len(f.chat.started), len(*deferred))
	}
	if got := f.st.sessions[home.ID].ProvisionState; got != domain.SessionProvisionProvisioning {
		t.Fatalf("stored state = %q, want provisioning", got)
	}

	(*deferred)[0]()
	stored := f.st.sessions[home.ID]
	if stored.ProvisionState != domain.SessionProvisionReady || len(f.chat.started) != 1 {
		t.Fatalf("after the background start: state %q, started %d", stored.ProvisionState, len(f.chat.started))
	}
	// What was sent while it started (the first message, worker reports)
	// waited in the chat queue; the start delivers it.
	if len(f.chat.drained) != 1 || f.chat.drained[0] != home.ID {
		t.Fatalf("drained = %v, want the home session's queue once", f.chat.drained)
	}
	if _, err := os.Stat(filepath.Join(f.folder(home.ID), "web")); err != nil {
		t.Fatalf("repo copy missing after the background start: %v", err)
	}
}

// A background start that fails is kept, marked failed with the reason, and
// Retry (resume) starts it again.
func TestBotHomeAsyncStartFailureShowsOnTheSessionAndRetries(t *testing.T) {
	f := newBotFixture(t)
	deferred := deferredBackground(f.m)
	f.chat.startErr = errors.New("provider refused the session")
	home := f.spawnHomeAsync(t)
	(*deferred)[0]()

	failed := f.st.sessions[home.ID]
	if failed.ProvisionState != domain.SessionProvisionFailed || !strings.Contains(failed.ProvisionError, "provider refused the session") {
		t.Fatalf("failed start = %q %q, want failed with the reason", failed.ProvisionState, failed.ProvisionError)
	}
	if failed.IsTerminated {
		t.Fatal("a failed background start ended the home session")
	}

	f.chat.startErr = nil
	if _, err := f.m.ResumeAgentWithMode(context.Background(), home.ID); err != nil {
		t.Fatalf("retry: %v", err)
	}
	retried := f.st.sessions[home.ID]
	if retried.ProvisionState != domain.SessionProvisionReady || retried.ProvisionError != "" || len(f.chat.started) != 2 {
		t.Fatalf("after retry: state %q error %q started %d", retried.ProvisionState, retried.ProvisionError, len(f.chat.started))
	}
	if len(f.chat.drained) != 1 || f.chat.drained[0] != home.ID {
		t.Fatalf("drained = %v, want the retry to deliver the queue", f.chat.drained)
	}
}

// A queue that cannot be delivered fails the start, kept for Retry.
func TestBotHomeAsyncFailsWhenItsQueueCannotBeDelivered(t *testing.T) {
	f := newBotFixture(t)
	deferred := deferredBackground(f.m)
	f.chat.drainErr = errors.New("provider rejected queued turn")
	home := f.spawnHomeAsync(t)
	(*deferred)[0]()
	failed := f.st.sessions[home.ID]
	if failed.ProvisionState != domain.SessionProvisionFailed || !strings.Contains(failed.ProvisionError, "provider rejected queued turn") || failed.IsTerminated {
		t.Fatalf("after a failed delivery: state %q error %q terminated %v", failed.ProvisionState, failed.ProvisionError, failed.IsTerminated)
	}
}

// A failed start whose agent is up anyway only needs its queue delivered.
func TestBotHomeRetryWithALiveAgentDeliversTheQueue(t *testing.T) {
	f := newBotFixture(t)
	deferred := deferredBackground(f.m)
	f.chat.drainErr = errors.New("provider rejected queued turn")
	home := f.spawnHomeAsync(t)
	(*deferred)[0]()
	f.chat.drainErr = nil
	f.chat.live = true
	if _, err := f.m.ResumeAgentWithMode(context.Background(), home.ID); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if got := f.st.sessions[home.ID].ProvisionState; got != domain.SessionProvisionReady || len(f.chat.started) != 1 || len(f.chat.drained) != 2 {
		t.Fatalf("after retry: state %q, started %d, drained %v", got, len(f.chat.started), f.chat.drained)
	}
}

// Deleting a bot while a Retry of its home start runs: the kill cancels the
// retry and waits for it, and a second retry meanwhile is refused.
func TestBotHomeKillCancelsARetry(t *testing.T) {
	f := newBotFixture(t)
	deferred := deferredBackground(f.m)
	f.chat.startErr = errors.New("provider refused the session")
	home := f.spawnHomeAsync(t)
	(*deferred)[0]()
	f.chat.startErr = nil
	blocked := &startBlockedUntilCancelled{recordingLauncher: f.chat, entered: make(chan struct{})}
	f.m.chat = blocked

	retried := make(chan error, 1)
	go func() {
		_, err := f.m.ResumeAgentWithMode(context.Background(), home.ID)
		retried <- err
	}()
	select {
	case <-blocked.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("retry never reached the agent")
	}
	rec := f.st.sessions[home.ID]
	if _, err := f.m.retryFailedBotStart(context.Background(), rec); !errors.Is(err, ErrResumeInProgress) {
		t.Fatalf("second retry err = %v, want resume in progress", err)
	}
	if _, err := f.m.Kill(context.Background(), home.ID); err != nil {
		t.Fatalf("kill during retry: %v", err)
	}
	select {
	case err := <-retried:
		if err == nil {
			t.Fatal("a cancelled retry reported success")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("retry still running after the kill returned")
	}
	if stored := f.st.sessions[home.ID]; !stored.IsTerminated || stored.ProvisionState == domain.SessionProvisionReady {
		t.Fatalf("after kill: terminated %v, state %q", stored.IsTerminated, stored.ProvisionState)
	}
}

// startBlockedUntilCancelled holds a chat start until its context ends, the
// way a slow provider start sits until a kill cancels it.
type startBlockedUntilCancelled struct {
	*recordingLauncher
	entered chan struct{}
}

func (l *startBlockedUntilCancelled) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	close(l.entered)
	<-ctx.Done()
	return ChatStarted{}, ctx.Err()
}

// Deleting a bot kills its home session while it may still be starting:
// the kill cancels the background start and waits for it, so nothing writes
// into the session's folder after the kill and it never turns ready.
func TestBotHomeKillCancelsItsBackgroundStart(t *testing.T) {
	f := newBotFixture(t)
	blocked := &startBlockedUntilCancelled{recordingLauncher: f.chat, entered: make(chan struct{})}
	f.m.chat = blocked
	home := f.spawnHomeAsync(t)
	select {
	case <-blocked.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("background start never reached the agent")
	}

	if _, err := f.m.Kill(context.Background(), home.ID); err != nil {
		t.Fatalf("kill while starting: %v", err)
	}
	f.m.asyncChatSpawnsMu.Lock()
	_, running := f.m.asyncChatSpawns[home.ID]
	f.m.asyncChatSpawnsMu.Unlock()
	if running {
		t.Fatal("kill returned while the background start was still running")
	}
	stored := f.st.sessions[home.ID]
	if !stored.IsTerminated || stored.ProvisionState == domain.SessionProvisionReady {
		t.Fatalf("after kill: terminated %v, state %q", stored.IsTerminated, stored.ProvisionState)
	}
}

// stageBotAttachment puts a file where chat and spawn attachments land in a
// session's folder.
func stageBotAttachment(t *testing.T, folder, name string) {
	t.Helper()
	path := filepath.Join(folder, attachmentsDir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(name), 0o600); err != nil {
		t.Fatal(err)
	}
}

// assertAttachmentKept checks a session's attachment is in durable storage,
// by putting it into an empty folder.
func assertAttachmentKept(t *testing.T, f *botFixture, id domain.SessionID, name string) {
	t.Helper()
	out := t.TempDir()
	if _, err := f.m.attachments.MaterializeWorkspace(context.Background(), id, out, nil); err != nil {
		t.Fatalf("materialize attachments of %s: %v", id, err)
	}
	if _, err := os.Stat(filepath.Join(out, attachmentsDir, name)); err != nil {
		t.Fatalf("attachment %s of %s not kept: %v", name, id, err)
	}
}

// A worker with an attachment in its chat is cleaned up on kill like any
// other: the attachment is kept in durable storage, not reported as the
// agent's uncommitted work.
func TestBotWorkerKillWithAnAttachmentRemovesItsFolder(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	stageBotAttachment(t, folder, "image-1.png")

	freed, err := f.m.Kill(context.Background(), worker.ID)
	if err != nil || !freed {
		t.Fatalf("kill worker with an attachment: freed %v err %v", freed, err)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("worker folder still there after kill: %v", err)
	}
	assertAttachmentKept(t, f, worker.ID, "image-1.png")
}

// A bot delete removes every folder whatever attachments its chats had, and
// keeps the attachments.
func TestBotDeleteWithAttachmentsRemovesTheBotFolder(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	stageBotAttachment(t, f.folder(home.ID), "image-2.png")
	stageBotAttachment(t, f.folder(worker.ID), "image-1.png")
	for _, id := range []domain.SessionID{home.ID, worker.ID} {
		if _, err := f.m.Kill(ctx, id); err != nil {
			t.Fatalf("kill %s: %v", id, err)
		}
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	if _, err := os.Stat(filepath.Dir(f.folder(home.ID))); !os.IsNotExist(err) {
		t.Fatalf("bot folder still there: %v", err)
	}
	assertAttachmentKept(t, f, home.ID, "image-2.png")
	assertAttachmentKept(t, f, worker.ID, "image-1.png")
}

// Cleaning the last kept folder of a deleted bot removes the bot's folder
// too, even with no cleanup steps saved for it.
func TestBotCleanupOfADeletedBotLeavesNoEmptyBotFolder(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	wip := filepath.Join(folder, "web", "wip.txt")
	if err := os.WriteFile(wip, []byte("wip"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, id := range []domain.SessionID{home.ID, worker.ID} {
		if _, err := f.m.Kill(ctx, id); err != nil {
			t.Fatalf("kill %s: %v", id, err)
		}
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	delete(f.st.bots, "bot-1")
	if err := removePendingBotCleanup(folder); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(wip); err != nil {
		t.Fatal(err)
	}
	if _, refusal := f.m.cleanupBotOne(ctx, f.st.sessions[worker.ID]); refusal.refused() {
		t.Fatalf("cleanup refused: %+v", refusal)
	}
	if _, err := os.Stat(filepath.Dir(folder)); !os.IsNotExist(err) {
		t.Fatalf("empty bot folder left behind: %v", err)
	}
}

// An attachment sent while the home session was starting reached only
// durable storage; finishing the start puts it in the folder before the
// queued message that names it goes out.
func TestBotStartPutsEarlyAttachmentsInTheFolder(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	early := t.TempDir()
	stageBotAttachment(t, early, "attachment-1.png")
	if err := f.m.attachments.ImportWorkspace(ctx, home.ID, early); err != nil {
		t.Fatal(err)
	}
	if err := f.m.finishBotStart(ctx, home.ID); err != nil {
		t.Fatalf("finish start: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.folder(home.ID), attachmentsDir, "attachment-1.png")); err != nil {
		t.Fatalf("early attachment not in the home folder: %v", err)
	}
}

// The bot's chat answers concisely and never shows its tool calls, error
// output or what it sends to workers; its workers keep their own contract.
func TestBotHomeTalksConciselyAndWorkersAreUnchanged(t *testing.T) {
	bot := domain.Bot{ID: "bot-1", Name: "Sentry Fixer", Settings: domain.BotSettings{Role: domain.BotRoleOrchestrator}}
	reposFile := botReposFileText([]SourceRepo{{Repo: botrepos.Repo{Name: "web"}, DefaultBranch: "main"}})
	home := buildBotSystemPromptText(domain.KindBot, botPromptContext{Bot: bot, ReposFile: reposFile}, "", nil)
	for _, want := range []string{
		"Answer only what the user asked, directly and concisely",
		"Never show or describe your tool calls, commands, their output, logs, error reports or stack traces, or what you send to workers",
		"Never paste the error.",
		"put a line holding only three dashes (---), with a blank line on each side, between them: each shows as its own bubble",
	} {
		if !strings.Contains(home, want) {
			t.Errorf("home prompt lacks %q", want)
		}
	}
	// It comes after the role, so it overrides the role's progress summaries.
	if strings.Index(home, botHomeVerbosityContract) < strings.Index(home, "## Your Role") {
		t.Error("the concise contract must follow the role")
	}
	worker := buildBotSystemPromptText(domain.KindWorker, botPromptContext{Bot: bot, Worked: []string{"web"}}, "", nil)
	if strings.Contains(worker, botHomeVerbosityContract) || !strings.Contains(worker, "- Confirm a request in one or two lines, then get on with it.") {
		t.Error("the worker prompt's How You Talk changed")
	}
}

// A bot made before REPOS.md was reserved may hold a repo of that name, whose
// copy sits where the file goes. Sync refuses it with an error that names the
// repo; once the user removes it, the next sync drops the copy and writes
// REPOS.md, for a running home and a stopped one alike.
func TestBotHomeWithARepoNamedLikeTheReposFile(t *testing.T) {
	for _, stopped := range []bool{false, true} {
		f := newBotFixture(t)
		ctx := context.Background()
		home := f.spawnHome(t)
		folder := f.folder(home.ID)
		repos := f.st.repos["bot-1"]
		legacy := domain.BotRepo{ID: "repo-legacy", BotID: "bot-1", Name: "repos.md", Path: f.web, DefaultBranch: "main"}
		if err := os.Remove(filepath.Join(folder, domain.BotReposFileName)); err != nil {
			t.Fatal(err)
		}
		if _, err := f.m.botWorkspace().Ensure(ctx, folder, []botrepos.Repo{{Name: legacy.Name, Path: legacy.Path, Ref: "main"}}); err != nil {
			t.Fatalf("place the old copy: %v", err)
		}
		f.st.repos["bot-1"] = append(append([]domain.BotRepo{}, repos...), legacy)
		if stopped {
			if _, err := f.m.Kill(ctx, home.ID); err != nil {
				t.Fatalf("kill home: %v", err)
			}
		}

		err := f.m.SyncBotHome(ctx, home.ID)
		if !errors.Is(err, domain.ErrInvalidBotRepo) || !strings.Contains(err.Error(), `"repos.md"`) || !strings.Contains(err.Error(), "remove it from the bot") {
			t.Fatalf("stopped=%v: sync with a repo named repos.md: err = %v", stopped, err)
		}

		f.st.repos["bot-1"] = repos
		if err := f.m.SyncBotHome(ctx, home.ID); err != nil {
			t.Fatalf("stopped=%v: sync after removing it: %v", stopped, err)
		}
		info, err := os.Lstat(filepath.Join(folder, domain.BotReposFileName))
		if err != nil || !info.Mode().IsRegular() {
			t.Fatalf("stopped=%v: REPOS.md after the old copy went: %v %v", stopped, info, err)
		}
		if got := readReposFile(t, folder); !strings.Contains(got, "- `web`") || !strings.Contains(got, "- `api`") {
			t.Fatalf("stopped=%v: REPOS.md = %q", stopped, got)
		}
	}
}

// A home start places its folder from the bot's repos as they are when it
// holds the home lock, not from the list it began with: a repo removed while
// it waited behind a sync is neither copied nor listed in REPOS.md.
func TestBotHomeStartPlacesTheReposCurrentUnderTheLock(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	bot := f.st.bots["bot-1"]
	all := f.st.repos["bot-1"]
	const id = domain.SessionID("home-race")
	stale, err := f.m.newSessionSource(bot, domain.KindBot, id, all, "")
	if err != nil {
		t.Fatal(err)
	}

	unlock := f.m.lockBotHome(id) // a repo sync is running
	type result struct {
		src SessionSource
		err error
	}
	done := make(chan result, 1)
	go func() {
		src, err := f.m.placeBotFolder(ctx, id, stale)
		done <- result{src, err}
	}()
	f.st.repos["bot-1"] = all[:1] // the sync removed api
	unlock()
	got := <-done
	if got.err != nil {
		t.Fatalf("place home: %v", got.err)
	}
	if len(got.src.Repos) != 1 || got.src.Repos[0].Name != "web" {
		t.Fatalf("placed repos = %+v, want only web", got.src.Repos)
	}
	folder := stale.Folder
	if text := readReposFile(t, folder); !strings.Contains(text, "- `web`") || strings.Contains(text, "`api`") {
		t.Fatalf("REPOS.md = %q, want only web", text)
	}
	if _, err := os.Stat(filepath.Join(folder, "api")); !os.IsNotExist(err) {
		t.Fatalf("removed repo was copied: %v", err)
	}
}
