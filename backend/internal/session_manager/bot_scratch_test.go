package sessionmanager

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A worker that names no repo is a scratch worker: its own plain folder at
// bots/<bot>/<session>, with no branch, worktree or PR rules.
func TestBotScratchWorkerRunsInAPlainFolder(t *testing.T) {
	f := newScratchBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)

	rec := f.st.sessions[worker.ID]
	folder := f.folder(worker.ID)
	if rec.Kind != domain.KindWorker || rec.BotID != "bot-1" || rec.ParentSessionID != home.ID || rec.ProjectID != "" || rec.BotRepoID != "" {
		t.Fatalf("scratch record = kind %q bot %q parent %q project %q repo %q", rec.Kind, rec.BotID, rec.ParentSessionID, rec.ProjectID, rec.BotRepoID)
	}
	if rec.Metadata.WorkspacePath != folder || rec.Metadata.Branch != "" || rec.Metadata.WorkspaceRepoPath != "" {
		t.Fatalf("scratch folder %q branch %q repo %q", rec.Metadata.WorkspacePath, rec.Metadata.Branch, rec.Metadata.WorkspaceRepoPath)
	}
	entries, err := os.ReadDir(folder)
	if err != nil {
		t.Fatalf("scratch folder: %v", err)
	}
	for _, entry := range entries {
		if entry.Name() == ".git" || isLinkedWorktree(filepath.Join(folder, entry.Name())) {
			t.Fatalf("scratch folder has git: %s", entry.Name())
		}
	}
	branch := f.m.botWorkerBranch(worker.ID)
	for _, repo := range []string{f.web, f.api} {
		if has, err := f.m.botWorkspace().HasBranch(context.Background(), repo, branch); err != nil || has {
			t.Fatalf("scratch worker made a branch in %s (err %v)", repo, err)
		}
	}
	if f.ws.createCount != 0 {
		t.Fatalf("the project workspace was used %d times", f.ws.createCount)
	}

	start := f.chat.started[len(f.chat.started)-1]
	if start.WorkspacePath != folder || start.Env["AO_BOT_ID"] != "bot-1" {
		t.Fatalf("scratch chat started in %q with env %v", start.WorkspacePath, start.Env)
	}
	if start.Env["FROM_REPO"] != "" {
		t.Fatalf("scratch worker got a repo's env: %v", start.Env)
	}
	for _, want := range []string{"## Bot Worker", "scratch folder", "not a git repo", "this needs a repository: <why>", "## Worker Reports", "progress for the bot."} {
		if !strings.Contains(start.SystemPrompt, want) {
			t.Errorf("scratch prompt missing %q:\n%s", want, start.SystemPrompt)
		}
	}
	for _, unwanted := range []string{"## Pull Requests for This Session", "## Worktree Git Isolation", "--pr-created", "own branch", "the bot's rules"} {
		if strings.Contains(start.SystemPrompt, unwanted) {
			t.Errorf("scratch prompt has %q:\n%s", unwanted, start.SystemPrompt)
		}
	}
}

// A scratch folder holding only AO's own files goes on kill; restore puts
// back an empty folder, still with no repo, and resumes the conversation.
func TestBotScratchWorkerKillRemovesAnAOOnlyFolderAndRestoreBringsItBack(t *testing.T) {
	f := newScratchBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	writeScratchHookFiles(t, folder)

	freed, err := f.m.Kill(context.Background(), worker.ID)
	if err != nil || !freed {
		t.Fatalf("kill scratch worker: freed %v err %v", freed, err)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("AO-only scratch folder still there after kill: %v", err)
	}

	starts := len(f.chat.started)
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore scratch worker: %v", err)
	}
	if info, err := os.Stat(folder); err != nil || !info.IsDir() {
		t.Fatalf("restored scratch folder: %v", err)
	}
	if len(f.chat.started) != starts+1 {
		t.Fatalf("restore started %d chats", len(f.chat.started)-starts)
	}
	resumed := f.chat.started[len(f.chat.started)-1]
	if resumed.ProviderConversationID == "" || resumed.WorkspacePath != folder || !strings.Contains(resumed.SystemPrompt, "scratch folder") {
		t.Fatalf("restore did not resume the scratch conversation in its folder: %+v", resumed)
	}
	if f.st.sessions[worker.ID].IsTerminated {
		t.Fatal("restored scratch worker still terminated")
	}
}

// A real agent's hooks are written while the folder is prepared, so Track
// records them in .ao-owned.json beside a self-ignoring .claude/.gitignore, as
// Claude Code's installer does. A scratch worker that wrote nothing still
// leaves only Orchestrator's files, and kill removes the folder.
func TestBotScratchWorkerKillRemovesAFolderPreparedByARealAgent(t *testing.T) {
	f := newScratchBotFixture(t)
	home := f.spawnHome(t)
	f.m.agents = singleAgent{agent: &claudeHooksAgent{}}
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	for _, name := range []string{".ao-owned.json", ".claude/settings.local.json", ".claude/.gitignore"} {
		if _, err := os.Stat(filepath.Join(folder, name)); err != nil {
			t.Fatalf("prepared folder lacks %s: %v", name, err)
		}
	}

	freed, err := f.m.Kill(context.Background(), worker.ID)
	if err != nil || !freed {
		t.Fatalf("kill scratch worker: freed %v err %v", freed, err)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		entries, _ := os.ReadDir(folder)
		t.Fatalf("scratch folder with only prepared files still there after kill (%v): %v", entries, err)
	}
}

// claudeHooksAgent installs hooks as Claude Code's adapter does: settings in
// .claude, claimed by a self-ignoring .gitignore carrying AO's sentinel.
type claudeHooksAgent struct{ fakeAgent }

func (claudeHooksAgent) GetAgentHooks(_ context.Context, cfg ports.WorkspaceHookConfig) error {
	dir := filepath.Join(cfg.WorkspacePath, ".claude")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "settings.local.json"), []byte("{}"), 0o600); err != nil {
		return err
	}
	return hookutil.EnsureWorkspaceGitignore(dir, "settings.local.json")
}

// Scratch work has no git to keep it, so any file of the user's keeps the
// whole folder on kill and on bot delete, recorded as preserved. A later
// cleanup removes it once only AO's files are left, and with it the deleted
// bot's folder.
func TestBotScratchWorkerKillKeepsItsFiles(t *testing.T) {
	f := newScratchBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	folder := f.folder(worker.ID)
	writeScratchHookFiles(t, folder)
	notes := filepath.Join(folder, "findings", "notes.md")
	if err := os.MkdirAll(filepath.Dir(notes), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(notes, []byte("results"), 0o600); err != nil {
		t.Fatal(err)
	}

	freed, err := f.m.Kill(context.Background(), worker.ID)
	if err != nil || freed {
		t.Fatalf("kill scratch worker with files: freed %v err %v", freed, err)
	}
	if !f.st.sessions[worker.ID].IsTerminated {
		t.Fatal("scratch worker not terminated")
	}
	for _, kept := range []string{notes, filepath.Join(folder, "hooks.json")} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("%s lost on kill: %v", kept, err)
		}
	}

	ctx := context.Background()
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	if _, err := os.Stat(notes); err != nil {
		t.Fatalf("bot delete lost scratch work: %v", err)
	}
	if _, err := os.Stat(f.folder(home.ID)); !os.IsNotExist(err) {
		t.Fatalf("home folder still there after bot delete: %v", err)
	}

	// The bot row goes, which clears the session's bot link; the user moves
	// their notes out, and a later cleanup removes the folder and the bot's.
	delete(f.st.bots, "bot-1")
	rec := f.st.sessions[worker.ID]
	rec.BotID = ""
	f.st.sessions[worker.ID] = rec
	if _, refusal := f.m.cleanupBotOne(ctx, rec); refusal != refusedDirty {
		t.Fatalf("cleanup with the notes still there: refusal %+v, want dirty", refusal)
	}
	if err := os.RemoveAll(filepath.Join(folder, "findings")); err != nil {
		t.Fatal(err)
	}
	if _, refusal := f.m.cleanupBotOne(ctx, rec); refusal.refused() {
		t.Fatalf("cleanup of an AO-only folder refused: %+v", refusal)
	}
	if _, err := os.Stat(filepath.Join(f.dataDir, domain.BotsDirName, "bot-1")); !os.IsNotExist(err) {
		t.Fatalf("deleted bot's folder still there after its last folder went: %v", err)
	}
}

// A bot with no repos still runs: its home session has an empty folder and
// starts scratch workers. A repo added later reaches the running home
// session and new workers without recreating the bot, and an existing
// scratch worker stays a scratch worker.
func TestBotWithoutReposWorksAndTakesARepoLater(t *testing.T) {
	f := newBotFixture(t)
	repos := f.st.repos["bot-1"]
	f.st.repos["bot-1"] = nil

	home := f.spawnHome(t)
	homeFolder := f.folder(home.ID)
	entries, err := os.ReadDir(homeFolder)
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	// OBJECTIVE.md, REPOS.md and the folder's record that Orchestrator wrote
	// them; no copies.
	if err != nil || !slices.Equal(names, []string{".ao-owned.json", domain.BotObjectiveFileName, domain.BotReposFileName}) {
		t.Fatalf("repo-less home folder = %v, err %v; want only OBJECTIVE.md, REPOS.md and their record", names, err)
	}
	if got := readReposFile(t, homeFolder); !strings.Contains(got, "None yet") {
		t.Fatalf("repo-less REPOS.md = %q", got)
	}
	homePrompt := f.chat.started[len(f.chat.started)-1].SystemPrompt
	for _, want := range []string{"`REPOS.md` in this folder is the source of truth", "None yet", "`ao spawn --name", "scratch folder"} {
		if !strings.Contains(homePrompt, want) {
			t.Errorf("repo-less home prompt missing %q:\n%s", want, homePrompt)
		}
	}
	if strings.Contains(homePrompt, "--repo") {
		t.Errorf("repo-less home prompt names --repo:\n%s", homePrompt)
	}
	scratchWorker := f.spawnWorker(t, home)
	// A scratch worker has no repo to start from.
	if _, _, _, err := f.m.Spawn(context.Background(), ports.SpawnConfig{
		Kind: domain.KindWorker, ParentSessionID: home.ID, BaseBranch: "main",
	}); !errors.Is(err, ErrBotSpawnInvalid) || !strings.Contains(err.Error(), "no repos yet") {
		t.Fatalf("base branch on a repo-less bot: err = %v", err)
	}

	// The user adds a repo: the bot service saves it, then syncs the home.
	f.st.repos["bot-1"] = repos[:1]
	if err := f.m.SyncBotHome(context.Background(), home.ID); err != nil {
		t.Fatalf("sync home after adding a repo: %v", err)
	}
	if got := headOf(t, filepath.Join(homeFolder, "web")); got != "HEAD" {
		t.Fatalf("home copy of the added repo is on %q, want detached", got)
	}
	if got := readReposFile(t, homeFolder); !strings.Contains(got, "- `web`") || strings.Contains(got, "None yet") {
		t.Fatalf("REPOS.md after adding a repo = %q", got)
	}

	worker := f.spawnWorker(t, home)
	branch := f.m.botWorkerBranch(worker.ID)
	if got := headOf(t, filepath.Join(f.folder(worker.ID), "web")); got != branch {
		t.Fatalf("worker in the added repo is on %q, want %q", got, branch)
	}
	if f.st.sessions[worker.ID].BotRepoID != "repo-web" {
		t.Fatalf("worker repo = %q", f.st.sessions[worker.ID].BotRepoID)
	}

	// The scratch worker started before the repo was added stays scratch.
	if _, err := f.m.Kill(context.Background(), scratchWorker.ID); err != nil {
		t.Fatalf("kill scratch worker: %v", err)
	}
	if _, err := f.m.RestoreWithMode(context.Background(), scratchWorker.ID); err != nil {
		t.Fatalf("restore scratch worker: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.folder(scratchWorker.ID), "web")); !os.IsNotExist(err) {
		t.Fatalf("restored scratch worker got the added repo: %v", err)
	}
	if got := f.st.sessions[scratchWorker.ID].Metadata.Branch; got != "" {
		t.Fatalf("restored scratch worker branch = %q", got)
	}
}

func TestBotReposFileWithoutReposPointsToScratch(t *testing.T) {
	msg := botReposFileText(nil)
	if !strings.Contains(msg, "# Repos") || !strings.Contains(msg, "None yet") || !strings.Contains(msg, "scratch folder") {
		t.Fatalf("repo-less REPOS.md = %q", msg)
	}
}

func readReposFile(t *testing.T, folder string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(folder, domain.BotReposFileName))
	if err != nil {
		t.Fatalf("read REPOS.md: %v", err)
	}
	return string(data)
}

// writeScratchHookFiles writes what an agent adapter leaves in a folder: hook
// config beside a self-ignoring .gitignore carrying AO's sentinel.
func writeScratchHookFiles(t *testing.T, folder string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(folder, ".gitignore"), []byte(hookutil.GitignoreSentinel+"\n/.gitignore\n/hooks.json\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "hooks.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

// Scratch work that needs code or a repository goes to the user: the scratch
// worker never makes a repository and asks through its bot, and the bot asks
// the user to add one, or with no repos to create one and choose its
// location. The home prompt says both, since its repos change under it.
func TestBotPromptsSendRepositoryNeedsToTheUser(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	withRepos := f.chat.started[len(f.chat.started)-1].SystemPrompt
	for _, want := range []string{"`ao spawn --name", "When work needs a repository that is not in REPOS.md", "ask the user to add it to you", "Never create one yourself."} {
		if !strings.Contains(withRepos, want) {
			t.Errorf("home prompt with repos missing %q:\n%s", want, withRepos)
		}
	}
	if strings.Contains(withRepos, "--repo") {
		t.Errorf("home prompt with repos names --repo:\n%s", withRepos)
	}
	f.spawnWorker(t, home)
	if repoWorker := f.chat.started[len(f.chat.started)-1].SystemPrompt; strings.Contains(repoWorker, "this needs a repository") {
		t.Errorf("a repo worker got the scratch repository rule:\n%s", repoWorker)
	}

	s := newScratchBotFixture(t)
	s.spawnWorker(t, s.spawnHome(t))
	scratch := s.chat.started[len(s.chat.started)-1].SystemPrompt
	for _, want := range []string{"Never run `git init` or create a repository, here or on GitHub.", "`ao report --needs-input --note \"this needs a repository: <why>\"`"} {
		if !strings.Contains(scratch, want) {
			t.Errorf("scratch prompt missing %q:\n%s", want, scratch)
		}
	}

	empty := newBotFixture(t)
	empty.st.repos["bot-1"] = nil
	empty.spawnHome(t)
	noRepos := empty.chat.started[len(empty.chat.started)-1].SystemPrompt
	for _, want := range []string{"\"Do you want to create a repository? Choose its location.\"", "or a scratch worker says it needs one", "Never create one yourself."} {
		if !strings.Contains(noRepos, want) {
			t.Errorf("repo-less home prompt missing %q:\n%s", want, noRepos)
		}
	}
	for _, unwanted := range []string{"a prototype", "use one of your repos"} {
		if strings.Contains(noRepos, unwanted) {
			t.Errorf("repo-less home prompt has %q:\n%s", unwanted, noRepos)
		}
	}
}

// Whether a worker is scratch comes from its record: a repo worker whose
// repos left the bot finds none with its branch, and is still no scratch
// worker, so it never resumes with the scratch prompt.
func TestBotRepoWorkerWithoutItsReposIsNotScratch(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	f.st.repos["bot-1"] = nil

	src, err := f.m.sessionSource(context.Background(), f.st.sessions[worker.ID])
	if err != nil {
		t.Fatal(err)
	}
	if len(src.Repos) != 0 || src.Scratch() {
		t.Fatalf("repo worker without repos read back as repos %v scratch %v", src.Repos, src.Scratch())
	}
	scratch := f.spawnWorker(t, home)
	if src, err := f.m.sessionSource(context.Background(), f.st.sessions[scratch.ID]); err != nil || !src.Scratch() {
		t.Fatalf("scratch worker: scratch %v err %v", src.Scratch(), err)
	}
}

// A worker inherits its bot's environment, so `ao spawn` inside it names the
// worker as parent. Only the bot's home session starts workers.
func TestBotWorkerCannotStartAnotherWorker(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	_, _, _, err := f.m.Spawn(context.Background(), ports.SpawnConfig{
		Kind: domain.KindWorker, ParentSessionID: worker.ID, Prompt: "nested",
	})
	if !errors.Is(err, ErrBotSpawnInvalid) {
		t.Fatalf("nested worker spawn err = %v", err)
	}
}

// newScratchBotFixture is a bot with no repos: the only bot that starts
// scratch workers.
func newScratchBotFixture(t *testing.T) *botFixture {
	t.Helper()
	f := newBotFixture(t)
	f.st.repos["bot-1"] = nil
	return f
}

// A bot with repos always starts workers on all of them, never in a scratch
// folder: a two-repo bot's worker gets both, a one-repo bot's worker its one.
func TestBotWorkerAlwaysGetsEveryRepo(t *testing.T) {
	f := newBotFixture(t)
	two := f.spawnWorker(t, f.spawnHome(t))
	if rec := f.st.sessions[two.ID]; rec.Metadata.Branch == "" || rec.BotRepoID != "" {
		t.Fatalf("two-repo worker = branch %q repo %q", rec.Metadata.Branch, rec.BotRepoID)
	}
	for _, name := range []string{"web", "api"} {
		if _, err := os.Stat(filepath.Join(f.folder(two.ID), name, ".git")); err != nil {
			t.Fatalf("two-repo worker has no %s worktree: %v", name, err)
		}
	}

	one := newBotFixture(t)
	one.st.repos["bot-1"] = one.st.repos["bot-1"][:1]
	worker := one.spawnWorker(t, one.spawnHome(t))
	rec := one.st.sessions[worker.ID]
	if rec.Metadata.Branch == "" || rec.BotRepoID != "repo-web" {
		t.Fatalf("a one-repo bot's worker = branch %q repo %q", rec.Metadata.Branch, rec.BotRepoID)
	}
	if _, err := os.Stat(filepath.Join(one.folder(worker.ID), "web", ".git")); err != nil {
		t.Fatalf("worker has no web worktree: %v", err)
	}
}
