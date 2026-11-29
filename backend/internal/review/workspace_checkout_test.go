package review

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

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
	for _, tc := range []string{"missing owner", "ambiguous owner", "missing worktree", "wrong origin", "different host"} {
		t.Run(tc, func(t *testing.T) {
			copy := *catalog
			copy.repos = slices.Clone(catalog.repos)
			copy.trees = slices.Clone(catalog.trees)
			target := pr
			switch tc {
			case "missing owner":
				target.Repo = ""
			case "different host":
				target.Host = "gitlab.com"
			case "ambiguous owner":
				copy.repos = append(copy.repos, copy.repos[0])
			case "missing worktree":
				copy.trees = slices.Delete(copy.trees, 1, 2)
			case "wrong origin":
				git(filepath.Join(root, "api"), "remote", "set-url", "origin", "https://github.com/fixture/cli")
				defer git(filepath.Join(root, "api"), "remote", "set-url", "origin", "https://github.com/fixture/api")
			}
			guard := &fakeLauncher{alive: true}
			st := &fakeStore{}
			eng := newEngineForTest(st, fakeSessions{rec: worker, ok: true}, fakePRs{prs: []domain.PullRequest{target}}, &copy, guard)
			if _, err := eng.TriggerWithOptions(t.Context(), worker.ID, TriggerOptions{PRURL: target.URL}); err == nil || guard.spawned || guard.notified || len(st.runs) > 0 {
				t.Fatalf("unsafe routing: err=%v", err)
			}
		})
	}
	second := pr
	second.URL = "https://github.com/fixture/cli/pull/3"
	second.Repo = "fixture/cli"
	second.Number = 3
	inputs := []domain.PullRequest{pr, second}
	e.projects = catalog
	if _, _, err := e.workspaceBatch(t.Context(), worker, inputs, Plan(inputs, nil), false); err == nil {
		t.Fatal("accepted mixed-repository batch")
	}
	selected, dir, err := e.workspaceBatch(t.Context(), worker, inputs, Plan(inputs, nil), true)
	if err != nil || len(selected) != 1 || selected[0].PRURL != pr.URL || dir != filepath.Join(root, "api") {
		t.Fatalf("auto batch: %v %s %v", selected, dir, err)
	}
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
		if e, ok := err.(*exec.ExitError); ok {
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
