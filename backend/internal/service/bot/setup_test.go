package bot

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// fakeGitHub stands in for gh: it knows one user and one org, records repo
// creations, and pushes land in a local bare repo per created repository.
type fakeGitHub struct {
	t       *testing.T
	root    string
	global  string
	created []string
}

func newFakeGitHub(t *testing.T) *fakeGitHub {
	t.Helper()
	root := t.TempDir()
	global := filepath.Join(root, "gitconfig")
	if err := os.WriteFile(global, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", global)
	return &fakeGitHub{t: t, root: root, global: global}
}

func (f *fakeGitHub) run(_ context.Context, _ string, args ...string) (string, error) {
	switch strings.Join(args, " ") {
	case "api user --jq .login":
		return "me", nil
	case "api user/orgs --jq .[].login":
		return "acme\n", nil
	}
	if len(args) >= 3 && args[0] == "repo" && args[1] == "create" {
		f.created = append(f.created, strings.Join(args[2:4], " "))
		bare := filepath.Join(f.root, strings.ReplaceAll(args[2], "/", "_")+".git")
		runGit(f.t, f.root, "init", "-q", "--bare", bare)
		runGit(f.t, f.root, "config", "--file", f.global, "url."+bare+".pushInsteadOf", "https://github.com/"+args[2]+".git")
		return "", ghSourcePush(args)
	}
	return "", errors.New("unexpected gh " + strings.Join(args, " "))
}

// ghSourcePush does what `gh repo create --source DIR --remote origin --push`
// does once the repository exists: add origin and push the current branch.
func ghSourcePush(args []string) error {
	source := ""
	for i, arg := range args {
		if arg == "--source" && i+1 < len(args) {
			source = args[i+1]
		}
	}
	if source == "" {
		return nil
	}
	if out, err := exec.Command("git", "-C", source, "remote", "add", "origin", "https://github.com/"+args[2]+".git").CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	if out, err := exec.Command("git", "-C", source, "push", "--quiet", "-u", "origin", "HEAD").CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	return nil
}

func newSetupService(t *testing.T, gh *fakeGitHub) (*Service, *fakeStore) {
	t.Helper()
	store := newFakeStore()
	events := &[]string{}
	return New(Deps{
		Store:    store,
		Sessions: &fakeSessions{store: store, events: events},
		Folders:  &fakeFolders{events: events},
		GH:       gh.run,
	}), store
}

func TestAddingABotRepoNeedsItReady(t *testing.T) {
	isolateGit(t)
	svc, store := newSetupService(t, newFakeGitHub(t))
	ctx := context.Background()
	root := t.TempDir()
	plain := mkdir(t, filepath.Join(root, "plain"))
	writeFile(t, filepath.Join(plain, "a.txt"), "a")

	_, err := svc.Create(ctx, CreateInput{Name: "B", Repos: []RepoInput{{Path: plain}}})
	var notReady *RepoNotReadyError
	if !errors.As(err, &notReady) || !errors.Is(err, ErrBotRepoNotReady) || len(notReady.Gaps) != 1 || notReady.Gaps[0] != GapNotGit {
		t.Fatalf("create with a plain folder err = %v", err)
	}
	if len(store.bots) != 0 {
		t.Fatal("a refused create left a bot")
	}

	ready := mkdir(t, filepath.Join(root, "ready"))
	runGit(t, ready, "init", "-q", "-b", "main")
	runGit(t, ready, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	runGit(t, ready, "remote", "add", "origin", "https://example.com/ready.git")
	bot, err := svc.Create(ctx, CreateInput{Name: "B", Repos: []RepoInput{{Path: ready}}})
	if err != nil {
		t.Fatalf("create with a ready repo: %v", err)
	}

	// A repo the bot already holds stays, even one that is not ready.
	held := domain.BotRepo{ID: "repo-old", BotID: bot.ID, Name: "plain", Path: plain}
	store.repos[bot.ID] = append(store.repos[bot.ID], held)
	// The add-time check skips it; the usual inspection then refuses a
	// folder that is not a Git repo at all, as before this check.
	_, err = svc.ReplaceRepos(ctx, bot.ID, []RepoInput{{Path: ready}, {Name: "plain", Path: plain}})
	if errors.Is(err, ErrBotRepoNotReady) || !errors.Is(err, domain.ErrInvalidBotRepo) {
		t.Fatalf("replace with a held plain folder err = %v", err)
	}
	// A held local repo with no origin is kept as it is.
	runGit(t, plain, "init", "-q", "-b", "main")
	runGit(t, plain, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	if _, err := svc.ReplaceRepos(ctx, bot.ID, []RepoInput{{Path: ready}, {Name: "plain", Path: plain}}); err != nil {
		t.Fatalf("replace keeping a held local repo: %v", err)
	}
}
