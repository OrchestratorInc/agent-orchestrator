package bot

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
		f.created = append(f.created, strings.Join(args[2:], " "))
		bare := filepath.Join(f.root, strings.ReplaceAll(args[2], "/", "_")+".git")
		runGit(f.t, f.root, "init", "-q", "--bare", bare)
		runGit(f.t, f.root, "config", "--file", f.global, "url."+bare+".pushInsteadOf", "https://github.com/"+args[2]+".git")
		return "", nil
	}
	return "", errors.New("unexpected gh " + strings.Join(args, " "))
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

func TestCheckRepo(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	ctx := context.Background()
	root := t.TempDir()

	ready := mkdir(t, filepath.Join(root, "ready"))
	runGit(t, ready, "init", "-q", "-b", "main")
	runGit(t, ready, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	runGit(t, ready, "remote", "add", "origin", "https://example.com/ready.git")
	check, err := svc.CheckRepo(ctx, ready)
	if err != nil || !check.Ready || len(check.Gaps) != 0 || check.Owners != nil {
		t.Fatalf("ready = %+v, %v", check, err)
	}

	local := mkdir(t, filepath.Join(root, "local"))
	runGit(t, local, "init", "-q", "-b", "main")
	runGit(t, local, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	check, err = svc.CheckRepo(ctx, local)
	if err != nil || check.Ready || len(check.Gaps) != 1 || check.Gaps[0].ID != GapNoRemote {
		t.Fatalf("local = %+v, %v", check, err)
	}

	plain := mkdir(t, filepath.Join(root, "My App"))
	writeFile(t, filepath.Join(plain, "main.go"), "package main\n")
	check, err = svc.CheckRepo(ctx, plain)
	if err != nil || check.Ready || check.Gaps[0].ID != GapNotGit || check.Name != "My-App" {
		t.Fatalf("plain = %+v, %v", check, err)
	}
	opts := check.Gaps[0].Options
	if len(opts) != 2 || opts[0].ID != OptionCreateGitHub || !opts[0].Recommended || opts[1].ID != OptionPickOther {
		t.Fatalf("options = %+v", opts)
	}
	if strings.Join(check.Owners, ",") != "me,acme" {
		t.Fatalf("owners = %v", check.Owners)
	}

	// Folders that can never be a bot repo are refused, not offered a fix.
	nested := mkdir(t, filepath.Join(root, "nested"))
	runGit(t, mkdir(t, filepath.Join(nested, "child")), "init", "-q")
	if _, err := svc.CheckRepo(ctx, nested); !errors.Is(err, ErrFolderNestedRepos) {
		t.Fatalf("nested err = %v", err)
	}
	if _, err := svc.CheckRepo(ctx, mkdir(t, filepath.Join(ready, "sub"))); !errors.Is(err, ErrFolderNotInitable) {
		t.Fatalf("inside err = %v", err)
	}
}

func TestPlanRepoSetupPreviewsTheFirstCommit(t *testing.T) {
	isolateGit(t)
	svc, _ := newSetupService(t, newFakeGitHub(t))
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "src", "a.ts"), "a")
	writeFile(t, filepath.Join(dir, "src", "b.ts"), "bb")
	writeFile(t, filepath.Join(dir, "package.json"), "{}")
	writeFile(t, filepath.Join(dir, ".env.local"), "KEY=1")
	writeFile(t, filepath.Join(dir, "node_modules", "x", "i.js"), "x")
	writeFile(t, filepath.Join(dir, "node_modules", "y.js"), "y")

	plan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if plan.Repository != "acme/proto" || !plan.Private || !plan.NewCommit {
		t.Fatalf("plan = %+v", plan)
	}
	if plan.Gitignore != "node_modules/\n.env.*\n" {
		t.Fatalf("gitignore = %q", plan.Gitignore)
	}
	if plan.IncludedFiles != 3 || plan.IncludedBytes != 5 {
		t.Fatalf("included %d files %d bytes: %+v", plan.IncludedFiles, plan.IncludedBytes, plan.Included)
	}
	if got := groupNames(plan.Included); got != "src/2,package.json1" {
		t.Fatalf("included = %s", got)
	}
	if got := groupNames(plan.LeftOut); got != "node_modules/2,.env.local1!" {
		t.Fatalf("left out = %s", got)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); !os.IsNotExist(err) {
		t.Fatal("plan made a repo")
	}

	// Without the suggested .gitignore, everything is committed.
	no := false
	plan, err = svc.PlanRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no})
	if err != nil || plan.Gitignore != "" || plan.IncludedFiles != 6 || len(plan.LeftOut) != 0 {
		t.Fatalf("plan without gitignore = %+v, %v", plan, err)
	}

	for _, bad := range []RepoSetupInput{
		{Path: dir, Option: OptionPickOther, Owner: "acme"},
		{Path: dir, Option: OptionCreateGitHub},
		{Path: dir, Option: OptionCreateGitHub, Owner: "acme", Name: "bad name"},
	} {
		if _, err := svc.PlanRepoSetup(ctx, bad); err == nil {
			t.Errorf("plan %+v succeeded", bad)
		}
	}
}

func groupNames(groups []RepoFileGroup) string {
	parts := make([]string, 0, len(groups))
	for _, g := range groups {
		name := g.Name
		if g.Dir {
			name += "/"
		}
		part := name + strconv.Itoa(g.Files)
		if g.Secret {
			part += "!"
		}
		parts = append(parts, part)
	}
	return strings.Join(parts, ",")
}

func TestApplyRepoSetupCreatesAndPushes(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	writeFile(t, filepath.Join(dir, ".env"), "KEY=1\n")

	res, err := svc.ApplyRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	var ids []string
	for _, step := range res.Steps {
		ids = append(ids, step.ID+"="+step.Detail)
	}
	if got := strings.Join(ids, ","); got != "git_init="+dir+",gitignore=,first_commit=2,github_created=private,pushed=main" {
		t.Fatalf("steps = %s", got)
	}
	if !res.Check.Ready || res.Repository != "acme/proto" || res.URL != "https://github.com/acme/proto" {
		t.Fatalf("result = %+v", res)
	}
	if strings.Join(gh.created, ";") != "acme/proto --private" {
		t.Fatalf("created = %v", gh.created)
	}
	if files := runGit(t, dir, "ls-files"); files != ".gitignore\nmain.go" {
		t.Fatalf("committed %q", files)
	}
	bare := filepath.Join(gh.root, "acme_proto.git")
	if runGit(t, bare, "rev-parse", "main") != runGit(t, dir, "rev-parse", "HEAD") {
		t.Fatal("main was not pushed")
	}

	// Ready now: applying again does nothing.
	again, err := svc.ApplyRepoSetup(ctx, RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil || len(again.Steps) != 0 || !again.Check.Ready || len(gh.created) != 1 {
		t.Fatalf("again = %+v, %v", again, err)
	}
}

func TestApplyRepoSetupOnALocalRepoOnlyAddsGitHub(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	dir := mkdir(t, filepath.Join(t.TempDir(), "lib"))
	runGit(t, dir, "init", "-q", "-b", "main")
	runGit(t, dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	public := false
	res, err := svc.ApplyRepoSetup(context.Background(), RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "me", Private: &public})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if len(res.Steps) != 2 || res.Steps[0].ID != "github_created" || res.Steps[0].Detail != "public" || !res.Check.Ready {
		t.Fatalf("result = %+v", res)
	}
	if count := runGit(t, dir, "rev-list", "--count", "HEAD"); count != "1" {
		t.Fatalf("commits = %s", count)
	}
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

func TestApplyRepoSetupReportsEachPlannedStep(t *testing.T) {
	isolateGit(t)
	gh := newFakeGitHub(t)
	svc, _ := newSetupService(t, gh)
	ctx := context.Background()
	dir := mkdir(t, filepath.Join(t.TempDir(), "proto"))
	writeFile(t, filepath.Join(dir, "main.go"), "package main\n")
	writeFile(t, filepath.Join(dir, ".env"), "KEY=1\n")
	in := RepoSetupInput{Path: dir, Option: OptionCreateGitHub, Owner: "acme"}

	plan, err := svc.PlanRepoSetup(ctx, in)
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if got := strings.Join(plan.Steps, ","); got != "git_init,gitignore,first_commit,github_created,pushed" {
		t.Fatalf("plan steps = %s", got)
	}
	var events []string
	res, err := svc.ApplyRepoSetupWithProgress(ctx, in, func(p RepoSetupProgress) { events = append(events, p.Step+":"+p.State) })
	if err != nil || !res.Check.Ready {
		t.Fatalf("apply = %+v, %v", res, err)
	}
	var want []string
	for _, step := range plan.Steps {
		want = append(want, step+":running", step+":done")
	}
	if strings.Join(events, ",") != strings.Join(want, ",") {
		t.Fatalf("events = %v, want %v", events, want)
	}

	// A repo without an origin only gets the GitHub steps; with no gitignore wanted, no gitignore step.
	lib := mkdir(t, filepath.Join(t.TempDir(), "lib"))
	runGit(t, lib, "init", "-q", "-b", "main")
	runGit(t, lib, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
	libPlan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: lib, Option: OptionCreateGitHub, Owner: "acme"})
	if err != nil || strings.Join(libPlan.Steps, ",") != "github_created,pushed" {
		t.Fatalf("lib plan = %+v, %v", libPlan.Steps, err)
	}
	no := false
	other := mkdir(t, filepath.Join(t.TempDir(), "other"))
	writeFile(t, filepath.Join(other, ".env"), "KEY=1\n")
	otherPlan, err := svc.PlanRepoSetup(ctx, RepoSetupInput{Path: other, Option: OptionCreateGitHub, Owner: "acme", Gitignore: &no})
	if err != nil || strings.Join(otherPlan.Steps, ",") != "git_init,first_commit,github_created,pushed" {
		t.Fatalf("other plan = %+v, %v", otherPlan.Steps, err)
	}
}
