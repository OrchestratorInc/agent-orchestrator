package review

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	codexreview "github.com/aoagents/agent-orchestrator/backend/internal/adapters/reviewer/codex"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type workspaceProbeRuntime struct {
	fakeRuntime
	probe  string
	output string
}

func (r *workspaceProbeRuntime) Create(ctx context.Context, c ports.RuntimeConfig) (ports.RuntimeHandle, error) {
	if i := slices.Index(c.Argv, "--"); len(c.Argv) > 2 && c.Argv[1] == "agent-process" && i >= 0 {
		c.Argv = c.Argv[i+1:]
	}
	if len(c.Argv) == 0 || !strings.EqualFold(strings.TrimSuffix(filepath.Base(c.Argv[0]), ".exe"), "codex") {
		return ports.RuntimeHandle{}, fmt.Errorf("unexpected command")
	}
	cmd := exec.CommandContext(ctx, r.probe, "-test.run=^TestWorkspaceReviewerProbeChild$")
	cmd.Dir = c.WorkspacePath
	out, err := cmd.CombinedOutput()
	r.output = string(out)
	if err != nil {
		return ports.RuntimeHandle{}, err
	}
	return r.fakeRuntime.Create(ctx, c)
}

type fakeGitHubRepos map[string]int64

func (f fakeGitHubRepos) ResolveGitHubRepository(_ context.Context, owner, name string) (ports.GitHubRepository, error) {
	id, ok := f[strings.ToLower(owner+"/"+name)]
	if !ok {
		return ports.GitHubRepository{}, errors.New("repository not found")
	}
	return ports.GitHubRepository{ID: id}, nil
}

type fixtureReviewProject struct {
	project domain.ProjectRecord
	repos   []domain.WorkspaceRepoRecord
	trees   []domain.SessionWorktreeRecord
}

func (f *fixtureReviewProject) GetProject(context.Context, string) (domain.ProjectRecord, bool, error) {
	return f.project, true, nil
}
func (f *fixtureReviewProject) ListWorkspaceRepos(context.Context, string) ([]domain.WorkspaceRepoRecord, error) {
	return f.repos, nil
}
func (f *fixtureReviewProject) ListSessionWorktrees(context.Context, domain.SessionID) ([]domain.SessionWorktreeRecord, error) {
	return f.trees, nil
}

func TestWorkspaceReviewerCheckout(t *testing.T) {
	root := t.TempDir()
	git := func(dir string, args ...string) string {
		t.Helper()
		c := exec.Command("git", args...)
		c.Dir = dir
		o, e := c.CombinedOutput()
		if e != nil {
			t.Fatalf("git %v: %v %s", args, e, o)
		}
		return strings.TrimSpace(string(o))
	}
	for _, repo := range []struct{ name, branch string }{{"", "main"}, {"api", "dev"}, {"cli", "main"}} {
		dir := filepath.Join(root, repo.name)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		git(dir, "init", "-q", "-b", repo.branch)
		if repo.name == "api" {
			if err := os.WriteFile(filepath.Join(dir, "child-only-test.sh"), []byte("echo API_CHILD_OK\n"), 0600); err != nil {
				t.Fatal(err)
			}
			git(dir, "add", "child-only-test.sh")
		}
		git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture-"+repo.name)
		if repo.name != "" {
			git(dir, "remote", "add", "origin", "https://github.com/fixture/"+repo.name+".git")
		}
	}
	sha := git(filepath.Join(root, "api"), "rev-parse", "HEAD")
	t.Setenv("AO_FIXTURE_HEAD", sha)
	name := "codex"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	probe := filepath.Join(t.TempDir(), name)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	payload, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(probe, payload, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", filepath.Dir(probe)+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("AO_9092_PROBE", "1")
	rt := &workspaceProbeRuntime{probe: probe}
	l := newTestLauncher(t, codexreview.New(), rt)
	catalog := &fixtureReviewProject{project: domain.ProjectRecord{ID: "mer", Kind: domain.ProjectKindWorkspace, RepoOriginURL: "https://github.com/fixture/root"}}
	git(root, "remote", "add", "origin", catalog.project.RepoOriginURL)
	worker := liveWorker()
	worker.Metadata.WorkspacePath = root
	worker.ReviewerHarness = domain.ReviewerCodex
	catalog.trees = append(catalog.trees, domain.SessionWorktreeRecord{SessionID: worker.ID, RepoName: domain.RootWorkspaceRepoName, WorktreePath: root})
	for _, name := range []string{"api", "cli"} {
		catalog.repos = append(catalog.repos, domain.WorkspaceRepoRecord{Name: name, RelativePath: name, RepoOriginURL: "git@github.com:fixture/" + name + ".git"})
		catalog.trees = append(catalog.trees, domain.SessionWorktreeRecord{SessionID: worker.ID, RepoName: name, WorktreePath: filepath.Join(root, name)})
	}
	store := &fakeStore{}
	launcher := &fakeLauncher{handle: "review-mer-1", alive: true}
	launcher.onSpawn = func(spec LaunchSpec) {
		spec.InterfaceMode = domain.ReviewerInterfaceTUI
		if _, err := l.Spawn(t.Context(), spec); err != nil {
			t.Fatal(err)
		}
	}
	e := newEngineForTest(store, fakeSessions{rec: worker, ok: true}, nil, catalog, launcher)
	ids := 0
	e.newID = func() string { ids++; return fmt.Sprintf("fixture-%d", ids) }
	for i, name := range []string{"api", "cli", "root"} {
		dir := root
		if name != "root" {
			dir = filepath.Join(root, name)
		}
		head := git(dir, "rev-parse", "HEAD")
		t.Setenv("AO_FIXTURE_HEAD", head)
		pr := domain.PullRequest{URL: "https://github.com/fixture/" + name + "/pull/1", Provider: "github", Host: "github.com", Repo: "fixture/" + name, Number: 1, HeadSHA: head}
		e.prs = fakePRs{prs: []domain.PullRequest{pr}}
		_, err := e.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{Harness: domain.ReviewerCodex, PRURL: pr.URL})
		if err != nil {
			t.Fatal(err)
		}
		t.Log(name, strings.ReplaceAll(rt.output, root, "<root>"))
		if launcher.spawnCount != i+1 || launcher.notified || rt.createCfg.WorkspacePath != dir || !strings.Contains(rt.output, "head_status=0") || strings.Contains(rt.output, "API_CHILD_OK") != (name == "api") {
			t.Fatalf("incorrect reviewer process for %s", name)
		}
		for j := range store.runs {
			store.runs[j].Status = domain.ReviewRunCompleted
			store.runs[j].Verdict = domain.VerdictApproved
		}
	}
	pr := domain.PullRequest{URL: "https://github.com/fixture/api/pull/2", Provider: "github", Host: "github.com", Repo: "fixture/api", Number: 2, HeadSHA: sha}
	api := filepath.Join(root, "api")
	remote := t.TempDir()
	git(remote, "clone", "--no-local", "--quiet", api, "advanced")
	advanced := filepath.Join(remote, "advanced")
	git(advanced, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "head-advanced")
	newHead := git(advanced, "rev-parse", "HEAD")
	for _, tc := range []string{"missing owner", "ambiguous owner", "missing worktree", "wrong origin", "different host", "advanced head", "invalid head"} {
		t.Run(tc, func(t *testing.T) {
			fixture := *catalog
			fixture.repos = slices.Clone(catalog.repos)
			fixture.trees = slices.Clone(catalog.trees)
			target := pr
			switch tc {
			case "missing owner":
				target.Repo = ""
			case "advanced head":
				target.HeadSHA = newHead
			case "invalid head":
				target.HeadSHA = "HEAD"
			case "different host":
				target.Host = "gitlab.com"
			case "ambiguous owner":
				fixture.repos = append(fixture.repos, fixture.repos[0])
			case "missing worktree":
				fixture.trees = slices.Delete(fixture.trees, 1, 2)
			case "wrong origin":
				git(filepath.Join(root, "api"), "remote", "set-url", "origin", "https://github.com/fixture/cli")
				defer git(filepath.Join(root, "api"), "remote", "set-url", "origin", "https://github.com/fixture/api")
			}
			guard := &fakeLauncher{alive: true}
			st := &fakeStore{}
			eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{target}}, &fixture, guard)
			if _, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{PRURL: target.URL}); err == nil || guard.spawned || guard.notified || len(st.runs) > 0 || st.review != nil || st.upsertCalls != 0 {
				t.Fatalf("unsafe routing: err=%v", err)
			}
		})
	}
	second := pr
	second.URL = "https://github.com/fixture/cli/pull/3"
	second.Repo = "fixture/cli"
	second.Number = 3
	second.HeadSHA = git(filepath.Join(root, "cli"), "rev-parse", "HEAD")
	inputs := []domain.PullRequest{pr, second}

	t.Run("manual trigger reviews one checkout and leaves the next repo due", func(t *testing.T) {
		st := &fakeStore{}
		launcher := &fakeLauncher{handle: "manual-pane"}
		eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: inputs}, catalog, launcher)
		result, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{})
		if err != nil || len(result.CreatedRuns) != 1 || result.CreatedRuns[0].PRURL != pr.URL || launcher.gotSpec.WorkspacePath != api {
			t.Fatalf("manual batch: result=%+v checkout=%q err=%v", result, launcher.gotSpec.WorkspacePath, err)
		}
		if len(result.Reviews) != 2 || result.Reviews[1].Status != ReviewStateNeedsReview || result.Reviews[1].LatestRun != nil {
			t.Fatalf("deferred PR lost its pending state: %+v", result.Reviews)
		}
		st.runs[0].Status, st.runs[0].Verdict = domain.ReviewRunCompleted, domain.VerdictApproved
		launcher.handle, launcher.launchID = "next-pane", ""
		result, err = eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{})
		if err != nil || len(result.CreatedRuns) != 1 || result.CreatedRuns[0].PRURL != second.URL || launcher.gotSpec.WorkspacePath != filepath.Join(root, "cli") {
			t.Fatalf("next manual batch: result=%+v checkout=%q err=%v", result, launcher.gotSpec.WorkspacePath, err)
		}
	})
	t.Run("auto skips ineligible heads and worktrees", func(t *testing.T) {
		for _, missingTree := range []bool{false, true} {
			fixture := *catalog
			blocked := pr
			if missingTree {
				fixture.trees = slices.Delete(slices.Clone(catalog.trees), 1, 2)
			} else {
				blocked.HeadSHA = newHead
			}
			st := &fakeStore{}
			launcher := &fakeLauncher{handle: "auto-pane"}
			eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{blocked, second}}, &fixture, launcher)
			result, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{Source: domain.ReviewTriggerAuto})
			if err != nil || len(result.CreatedRuns) != 1 || result.CreatedRuns[0].PRURL != second.URL || launcher.gotSpec.WorkspacePath != filepath.Join(root, "cli") {
				t.Fatalf("auto batch with missingTree=%t: result=%+v checkout=%q err=%v", missingTree, result, launcher.gotSpec.WorkspacePath, err)
			}
		}

		missing := pr
		missing.HeadSHA = newHead
		st := &fakeStore{}
		launcher := &fakeLauncher{}
		eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{missing}}, catalog, launcher)
		result, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{Source: domain.ReviewTriggerAuto})
		if err != nil || result.Created || launcher.spawned || st.review != nil || len(st.runs) != 0 {
			t.Fatalf("ineligible auto batch: result=%+v err=%v", result, err)
		}
	})

	t.Run("repository renamed on GitHub", func(t *testing.T) {
		renamed := pr
		renamed.URL, renamed.Repo = "https://github.com/new-owner/api/pull/2", "new-owner/api"
		sameID := fakeGitHubRepos{"fixture/api": 1, "new-owner/api": 1, "fixture/cli": 2, "fixture/root": 3}
		for _, tc := range []struct {
			name     string
			origin   string
			repos    ports.GitHubRepositoryResolver
			rejected bool
		}{
			{name: "registered under the old name", origin: "fixture/api", repos: sameID},
			{name: "checkout origin already updated", origin: "new-owner/api", repos: sameID},
			{name: "checkout origin is another repository", origin: "fixture/cli", repos: sameID, rejected: true},
			{name: "different repository", origin: "fixture/api", repos: fakeGitHubRepos{"fixture/api": 1, "new-owner/api": 9}, rejected: true},
			{name: "lookup fails", origin: "fixture/api", repos: fakeGitHubRepos{}, rejected: true},
			{name: "no resolver", origin: "fixture/api", rejected: true},
		} {
			for _, source := range []domain.ReviewTriggerSource{domain.ReviewTriggerManual, domain.ReviewTriggerAuto} {
				t.Run(tc.name+" "+string(source), func(t *testing.T) {
					git(api, "remote", "set-url", "origin", "https://github.com/"+tc.origin+".git")
					t.Cleanup(func() { git(api, "remote", "set-url", "origin", "https://github.com/fixture/api.git") })
					launcher := &fakeLauncher{handle: "renamed-pane"}
					eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{renamed}}, catalog, launcher)
					eng.githubRepos = tc.repos
					_, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{Source: source})
					if tc.rejected {
						if launcher.spawned || (source == domain.ReviewTriggerManual && !errors.Is(err, ErrInvalid)) {
							t.Fatalf("reviewed an unverified repository: spawned=%t err=%v", launcher.spawned, err)
						}
						return
					}
					if err != nil || launcher.gotSpec.WorkspacePath != api {
						t.Fatalf("renamed repository: checkout=%q err=%v", launcher.gotSpec.WorkspacePath, err)
					}
				})
			}
		}

		row := domain.Review{ID: "renamed-history", SessionID: worker.ID, Harness: domain.ReviewerCodex}
		st := &fakeStore{review: &row, runs: []domain.ReviewRun{
			{ID: "old-name", ReviewID: row.ID, SessionID: worker.ID, Harness: row.Harness, PRURL: pr.URL, TargetSHA: sha, Status: domain.ReviewRunCompleted},
			{ID: "new-name", ReviewID: row.ID, SessionID: worker.ID, Harness: row.Harness, PRURL: renamed.URL, TargetSHA: sha, CreatedAt: time.Unix(1, 0), Status: domain.ReviewRunCompleted},
		}}
		launcher := &fakeLauncher{handle: "restored"}
		eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, nil, catalog, launcher)
		eng.githubRepos = sameID
		if _, err := eng.RestoreReviewer(t.Context(), worker.ID); err != nil || launcher.gotSpec.WorkspacePath != api {
			t.Fatalf("restore across a rename: checkout=%q err=%v", launcher.gotSpec.WorkspacePath, err)
		}
	})

	t.Run("old and new repository names in separate checkouts are reviewed separately", func(t *testing.T) {
		cli := filepath.Join(root, "cli")
		git(cli, "remote", "set-url", "origin", "https://github.com/new-owner/api.git")
		t.Cleanup(func() { git(cli, "remote", "set-url", "origin", "https://github.com/fixture/cli.git") })
		fixture := *catalog
		fixture.repos = slices.Clone(catalog.repos)
		fixture.repos[1].RepoOriginURL = "https://github.com/new-owner/api.git"
		other := domain.PullRequest{URL: "https://github.com/new-owner/api/pull/3", Provider: "github", Host: "github.com", Repo: "new-owner/api", Number: 3, HeadSHA: git(cli, "rev-parse", "HEAD")}
		launcher := &fakeLauncher{handle: "alias-pane"}
		eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{pr, other}}, &fixture, launcher)
		eng.githubRepos = fakeGitHubRepos{"fixture/api": 1, "new-owner/api": 1}
		result, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{})
		if err != nil || len(result.CreatedRuns) != 1 || result.CreatedRuns[0].PRURL != pr.URL || launcher.gotSpec.WorkspacePath != api {
			t.Fatalf("batch spans checkouts: runs=%+v checkout=%q err=%v", result.CreatedRuns, launcher.gotSpec.WorkspacePath, err)
		}
	})

	t.Run("fork and upstream sharing the root checkout are reviewed separately", func(t *testing.T) {
		fixture := *catalog
		fixture.project.Config.CanonicalRepoURL = "https://github.com/upstream/root"
		head := git(root, "rev-parse", "HEAD")
		fork := domain.PullRequest{URL: "https://github.com/fixture/root/pull/5", Provider: "github", Host: "github.com", Repo: "fixture/root", Number: 5, HeadSHA: head}
		upstream := domain.PullRequest{URL: "https://github.com/upstream/root/pull/6", Provider: "github", Host: "github.com", Repo: "upstream/root", Number: 6, HeadSHA: head}
		launcher := &fakeLauncher{handle: "fork-pane"}
		eng := newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{fork, upstream}}, &fixture, launcher)
		eng.githubRepos = fakeGitHubRepos{"fixture/root": 1, "upstream/root": 2}
		result, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{})
		if err != nil || len(result.CreatedRuns) != 1 || result.CreatedRuns[0].PRURL != fork.URL || launcher.gotSpec.WorkspacePath != root {
			t.Fatalf("batch spans repositories: runs=%+v checkout=%q err=%v", result.CreatedRuns, launcher.gotSpec.WorkspacePath, err)
		}
	})

	t.Run("legacy root without a session worktree row", func(t *testing.T) {
		project := catalog.project
		rootPR := domain.PullRequest{URL: "https://github.com/fixture/root/pull/4", Provider: "github", Host: "github.com", Repo: "fixture/root", HeadSHA: git(root, "rev-parse", "HEAD")}
		for _, canonicalOnly := range []bool{false, true} {
			if canonicalOnly {
				project.Config.CanonicalRepoURL = project.RepoOriginURL
				project.RepoOriginURL = ""
			}
			got, err := reviewCheckout(t.Context(), project, worker, catalog.repos, catalog.trees[1:], rootPR, rootPR.HeadSHA, repositoryRenames{})
			if err != nil || got != root {
				t.Fatalf("canonicalOnly=%t: checkout=%q err=%v", canonicalOnly, got, err)
			}
		}
		if _, err := reviewCheckout(t.Context(), project, worker, catalog.repos, nil, rootPR, "HEAD", repositoryRenames{}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("legacy root accepted unpinned head: %v", err)
		}
	})
	t.Run("root reached through a Linux symlink", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("Linux symlink coverage")
		}
		alias := filepath.Join(t.TempDir(), "workspace")
		if err := os.Symlink(root, alias); err != nil {
			t.Fatal(err)
		}
		linkedWorker := worker
		linkedWorker.Metadata.WorkspacePath = alias
		rootPR := domain.PullRequest{URL: "https://github.com/fixture/root/pull/4", Provider: "github", Host: "github.com", Repo: "fixture/root"}
		if got, err := reviewCheckout(t.Context(), catalog.project, linkedWorker, catalog.repos, nil, rootPR, git(root, "rev-parse", "HEAD"), repositoryRenames{}); err != nil || got != alias {
			t.Fatalf("verified root alias: checkout=%q err=%v", got, err)
		}
	})
	t.Run("worktree path uses Windows casing", func(t *testing.T) {
		if runtime.GOOS != "windows" {
			t.Skip("Windows path case coverage")
		}
		trees := slices.Clone(catalog.trees)
		trees[1].WorktreePath = filepath.ToSlash(strings.ToUpper(api))
		path, err := reviewCheckout(t.Context(), catalog.project, worker, catalog.repos, trees, pr, sha, repositoryRenames{})
		if err != nil || !sameWorkspacePath(path, api) {
			t.Fatalf("equivalent Windows checkout: path=%q err=%v", path, err)
		}
	})

	t.Run("untracked due pull request", func(t *testing.T) {
		due := Plan(inputs, nil)
		workspace, err := e.workspaceReview(t.Context(), worker)
		if err != nil {
			t.Fatal(err)
		}
		for _, prs := range [][]domain.PullRequest{nil, inputs[:1]} {
			for _, auto := range []bool{false, true} {
				_, _, err := workspace.batch(t.Context(), worker, prs, due, auto, "")
				if !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), "not tracked in this workspace") {
					t.Fatalf("auto=%t prs=%d: error=%v", auto, len(prs), err)
				}
			}
		}
	})
	t.Run("busy automatic sweep defers without replacing workspace reviewer", func(t *testing.T) {
		harness := domain.ReviewerCodex
		row := domain.Review{ID: "busy-workspace-review", SessionID: worker.ID, Harness: harness, ReviewerHandleID: "busy-pane"}
		st := &fakeStore{review: &row, runs: []domain.ReviewRun{
			{ID: "running", ReviewID: row.ID, SessionID: worker.ID, Harness: harness, PRURL: pr.URL, TargetSHA: pr.HeadSHA, Status: domain.ReviewRunRunning},
		}}
		launcher := &fakeLauncher{alive: true}
		eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: inputs}, catalog, launcher)
		result, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{Source: domain.ReviewTriggerAuto})
		if err != nil || result.Created || launcher.spawned || launcher.notified || len(st.runs) != 1 || st.runs[0].Status != domain.ReviewRunRunning {
			t.Fatalf("busy auto sweep modified active work: result=%+v err=%v", result, err)
		}
	})

	t.Run("restore legacy run without ReviewID at workspace root", func(t *testing.T) {
		for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceTUI, domain.ReviewerInterfaceChat} {
			row := domain.Review{ID: "legacy", SessionID: worker.ID, Harness: domain.ReviewerCodex, InterfaceMode: mode, ProviderConversationID: "provider"}
			st := &fakeStore{review: &row, recoverableReviews: []domain.Review{row}, runs: []domain.ReviewRun{
				{ID: "legacy-run", SessionID: worker.ID, Harness: row.Harness, PRURL: pr.URL, TargetSHA: sha, Status: domain.ReviewRunCompleted},
			}}
			launcher := &fakeLauncher{handle: "restored", interfaceMode: mode}
			eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, nil, catalog, launcher)
			var err error
			if mode == domain.ReviewerInterfaceChat {
				err = eng.RecoverChatReviewers(t.Context())
			} else {
				_, err = eng.RestoreReviewer(t.Context(), worker.ID)
			}
			if err != nil || !launcher.restored || launcher.gotSpec.WorkspacePath != root {
				t.Fatalf("legacy %s restore: checkout=%q err=%v", mode, launcher.gotSpec.WorkspacePath, err)
			}
		}
	})

	t.Run("origin identity is case-insensitive only for GitHub", func(t *testing.T) {
		git(api, "remote", "set-url", "origin", "https://github.com/FIXTURE/API.git")
		t.Cleanup(func() { git(api, "remote", "set-url", "origin", "https://github.com/fixture/api.git") })
		if got, err := reviewCheckout(t.Context(), catalog.project, worker, catalog.repos, catalog.trees, pr, pr.HeadSHA, repositoryRenames{}); err != nil || got != api {
			t.Fatalf("equivalent GitHub origin failed: %q %v", got, err)
		}
		git(api, "remote", "set-url", "origin", "https://gitlab.com/FIXTURE/api.git")
		repos := slices.Clone(catalog.repos)
		repos[0].RepoOriginURL = "https://gitlab.com/fixture/api.git"
		target := pr
		target.Provider, target.Host = "gitlab", "gitlab.com"
		if _, err := reviewCheckout(t.Context(), catalog.project, worker, repos, catalog.trees, target, target.HeadSHA, repositoryRenames{}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("different GitLab namespace accepted: %v", err)
		}
	})

	for _, mode := range []domain.ReviewerInterfaceMode{domain.ReviewerInterfaceTUI, domain.ReviewerInterfaceChat} {

		t.Run("queue in the same checkout "+string(mode), func(t *testing.T) {
			st := &fakeStore{}
			launcher := &fakeLauncher{handle: "serving-pane", interfaceMode: mode, agentSessionID: "retained-conversation"}
			eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{pr}}, catalog, launcher)
			first, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{})
			if err != nil || !first.Created {
				t.Fatalf("start reviewer: %+v %v", first, err)
			}
			serving := *st.review
			next := pr
			next.Number = 4
			next.URL = "https://github.com/fixture/api/pull/4"
			eng.prs = fakePRs{prs: []domain.PullRequest{pr, second, next}}
			result, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{})
			if err != nil || len(result.CreatedRuns) != 1 || result.CreatedRuns[0].PRURL != next.URL {
				t.Fatalf("queue in serving checkout: %+v %v", result, err)
			}
			if launcher.spawnCount != 1 || !launcher.notified || launcher.destroyCalls != 0 || launcher.gotSpec.WorkspacePath != api ||
				st.review.ReviewerLaunchID != serving.ReviewerLaunchID || st.review.AgentSessionID != serving.AgentSessionID || st.review.WorkspaceCheckoutRunID != first.Run.ID {
				t.Fatalf("queue replaced the %s reviewer: spec=%+v row=%+v", mode, launcher.gotSpec, st.review)
			}
			if _, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{PRURL: second.URL}); !errors.Is(err, ErrReviewAlreadyRunning) || launcher.spawnCount != 1 {
				t.Fatalf("cross-checkout trigger disturbed running %s reviewer: %v", mode, err)
			}
		})
		t.Run("restore "+string(mode), func(t *testing.T) {
			harness := domain.ReviewerCodex
			row := domain.Review{ID: "retained", SessionID: worker.ID, Harness: harness, InterfaceMode: mode, ReviewerLaunchID: "previous-launch", ProviderConversationID: "retained-provider"}
			st := &fakeStore{review: &row, recoverableReviews: []domain.Review{row}, runs: []domain.ReviewRun{
				{ID: "old-api", ReviewID: row.ID, SessionID: worker.ID, Harness: harness, PRURL: pr.URL, TargetSHA: sha, LaunchID: row.ReviewerLaunchID, CreatedAt: time.Unix(1, 0), Status: domain.ReviewRunCompleted},
				{ID: "new-cli", ReviewID: row.ID, SessionID: worker.ID, Harness: harness, PRURL: second.URL, TargetSHA: second.HeadSHA, LaunchID: "unrelated", CreatedAt: time.Unix(2, 0), Status: domain.ReviewRunFailed},
			}}
			restorer := &fakeLauncher{handle: "restored", interfaceMode: mode}
			engine := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, nil, catalog, restorer)
			// The chat startup recovery path may run before the PR tracker is
			// available; terminal restore must also work after a PR is untracked.
			if mode == domain.ReviewerInterfaceChat {
				engine.prs = nil
			} else {
				engine.prs = fakePRs{prs: []domain.PullRequest{second}}
			}
			var err error
			if mode == domain.ReviewerInterfaceChat {
				err = engine.RecoverChatReviewers(t.Context())
			} else {
				_, err = engine.RestoreReviewer(t.Context(), worker.ID)
			}
			if err != nil || !restorer.restored || restorer.gotSpec.WorkspacePath != api {
				t.Fatalf("restore used wrong checkout: restored=%t cwd=%q err=%v", restorer.restored, restorer.gotSpec.WorkspacePath, err)
			}

			restorer.restored, restorer.launchID = false, ""
			firstRestoreLaunch := st.review.ReviewerLaunchID
			if mode == domain.ReviewerInterfaceChat {
				st.recoverableReviews = []domain.Review{*st.review}
				err = engine.RecoverChatReviewers(t.Context())
			} else {
				_, err = engine.RestoreReviewer(t.Context(), worker.ID)
			}
			if err != nil || !restorer.restored || restorer.gotSpec.WorkspacePath != api ||
				st.review.ReviewerLaunchID == firstRestoreLaunch || st.review.WorkspaceCheckoutRunID != "old-api" {
				t.Fatalf("repeat restore lost checkout: restored=%t cwd=%q row=%+v err=%v", restorer.restored, restorer.gotSpec.WorkspacePath, st.review, err)
			}

			if mode == domain.ReviewerInterfaceChat && restorer.gotSpec.ProviderConversationID != row.ProviderConversationID {
				t.Fatalf("repeat Chat restore lost the provider conversation: %+v", restorer.gotSpec)
			}

			st.mutateReview(harness, func(r *domain.Review) { r.WorkspaceCheckoutRunID = "" })
			restorer.restored = false
			if _, err := engine.RestoreReviewer(t.Context(), worker.ID); !errors.Is(err, ErrInvalid) || restorer.restored {
				t.Fatalf("restore guessed an ambiguous checkout: restored=%t err=%v", restorer.restored, err)
			}

		})
	}
	t.Run("replacement write failure restores prior terminal launch", func(t *testing.T) {
		harness := domain.ReviewerCodex
		old := domain.Review{
			ID: "retained-workspace-review", SessionID: worker.ID, ProjectID: worker.ProjectID,
			Harness: harness, InterfaceMode: domain.ReviewerInterfaceTUI,
			ReviewerHandleID: "prior-pane", ReviewerLaunchID: "prior-launch", AgentSessionID: "prior-native",
			ReviewerActivityState: domain.ActivityExited,
		}
		writeErr := errors.New("final workspace replacement write failed")
		st := &fakeStore{review: &old, upsertErr: writeErr, upsertErrCall: 3}
		launcher := &fakeLauncher{handle: "replacement-pane", alive: true}
		eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{pr}}, catalog, launcher)
		if _, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{PRURL: pr.URL}); !errors.Is(err, writeErr) {
			t.Fatalf("Trigger error = %v, want final persistence failure", err)
		}
		if !launcher.spawned || launcher.gotSpec.WorkspacePath != api || launcher.destroyCalls != 1 || launcher.destroyedHandle != "replacement-pane" {
			t.Fatalf("only the failed checkout replacement should be destroyed: spawned=%t cwd=%q destroys=%d destroyed=%q", launcher.spawned, launcher.gotSpec.WorkspacePath, launcher.destroyCalls, launcher.destroyedHandle)
		}
		if got := st.review; got == nil || got.ReviewerHandleID != old.ReviewerHandleID || got.ReviewerLaunchID != old.ReviewerLaunchID || got.AgentSessionID != old.AgentSessionID || got.ReviewerActivityState != old.ReviewerActivityState {
			t.Fatalf("stored reviewer = %+v, want prior pane, launch, native session and activity restored", got)
		}
		if len(st.runs) != 1 || st.runs[0].Status != domain.ReviewRunFailed {
			t.Fatalf("runs = %+v, want only the replacement attempt failed", st.runs)
		}
	})
	t.Run("stale policy replacement write failure settles restarted passes", func(t *testing.T) {
		harness := domain.ReviewerCodex
		old := domain.Review{
			ID: "stale-workspace-review", SessionID: worker.ID, ProjectID: worker.ProjectID,
			Harness: harness, InterfaceMode: domain.ReviewerInterfaceTUI,
			ReviewerHandleID: "review-mer-1", ReviewerLaunchID: "prior-launch", AgentSessionID: "prior-native",
			WorkspaceCheckoutRunID: "run-other-pr", ReviewerActivityState: domain.ActivityActive,
		}
		otherRun := domain.ReviewRun{
			ID: "run-other-pr", ReviewID: old.ID, SessionID: worker.ID,
			PRURL: "https://github.com/fixture/api/pull/9", TargetSHA: "other-sha",
			Harness: harness, LaunchID: old.ReviewerLaunchID, Status: domain.ReviewRunRunning,
		}
		writeErr := errors.New("final workspace replacement write failed")
		st := &fakeStore{review: &old, runs: []domain.ReviewRun{otherRun}, upsertErr: writeErr, upsertErrCall: 3}
		launcher := &fakeLauncher{handle: old.ReviewerHandleID, alive: true, policyStale: true}
		eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{pr}}, catalog, launcher)
		if _, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{PRURL: pr.URL}); !errors.Is(err, writeErr) {
			t.Fatalf("Trigger error = %v, want final persistence failure", err)
		}
		if !launcher.spawned || launcher.destroyCalls != 1 || launcher.destroyedHandle != old.ReviewerHandleID {
			t.Fatalf("expected spawned replacement handle destroyed: spawned=%t destroys=%d destroyed=%q", launcher.spawned, launcher.destroyCalls, launcher.destroyedHandle)
		}
		if got := st.review; got == nil || got.ReviewerActivityState != domain.ActivityExited {
			t.Fatalf("stored reviewer = %+v, want activity exited", got)
		}
		for _, run := range st.runs {
			if run.Status != domain.ReviewRunFailed {
				t.Fatalf("run %s = %s, want failed after replacement teardown", run.ID, run.Status)
			}
		}
	})
	// Single-repository projects use the worker's checkout even with legacy PR metadata.
	catalog.project.Kind = domain.ProjectKindSingleRepo
	normal := &fakeLauncher{handle: "review-mer-1"}
	e = newEngineForTest(&fakeStore{}, fakeSessions{rec: worker, ok: true}, prAt("sha1"), catalog, normal)
	if _, err := e.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{}); err != nil || normal.gotSpec.WorkspacePath != root {
		t.Fatalf("single repo: %v %s", err, normal.gotSpec.WorkspacePath)
	}
}

func TestWorkspaceReviewerProbeChild(t *testing.T) {
	if os.Getenv("AO_9092_PROBE") != "1" {
		return
	}
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	fmt.Println("cwd=" + cwd)
	cmd := exec.Command("git", "cat-file", "-e", os.Getenv("AO_FIXTURE_HEAD")+"^{commit}")
	if err := cmd.Run(); err != nil {
		var e *exec.ExitError
		if errors.As(err, &e) {
			fmt.Printf("head_status=%d\n", e.ExitCode())
		} else {
			t.Fatal(err)
		}
	} else {
		fmt.Println("head_status=0")
	}
	if _, err := os.ReadFile("child-only-test.sh"); err == nil {
		fmt.Println("API_CHILD_OK")
		fmt.Println("marker_status=0")
	} else {
		fmt.Println("marker_status=2")
	}
}
