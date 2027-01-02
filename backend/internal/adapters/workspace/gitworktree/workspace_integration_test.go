package gitworktree

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestWorkspaceIntegrationCreateRestoreDestroy(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/one"}

	info, err := ws.Create(ctx, cfg)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if info.Path != filepath.Join(ws.managedRoot, "proj", "sess") || info.Branch != cfg.Branch || info.SessionID != cfg.SessionID || info.ProjectID != cfg.ProjectID {
		t.Fatalf("info = %#v", info)
	}
	if _, err := os.Stat(filepath.Join(info.Path, "README.md")); err != nil {
		t.Fatalf("created worktree missing seed file: %v", err)
	}

	restored, err := ws.Restore(ctx, cfg)
	if err != nil {
		t.Fatalf("restore registered: %v", err)
	}
	if restored.Path != info.Path || restored.Branch != cfg.Branch {
		t.Fatalf("restored = %#v", restored)
	}

	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy: %v", err)
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("path after destroy stat err = %v, want not exist", err)
	}

	restored, err = ws.Restore(ctx, cfg)
	if err != nil {
		t.Fatalf("restore after destroy: %v", err)
	}
	if restored.Path != info.Path || restored.Branch != cfg.Branch {
		t.Fatalf("restored after destroy = %#v", restored)
	}
	if err := ws.Destroy(ctx, restored); err != nil {
		t.Fatalf("destroy restored: %v", err)
	}
}

func TestWorkspaceIntegrationRestoreUsesLastCheckedOutBranch(t *testing.T) {
	git := requireGit(t)
	const sessionBranch, prBranch = "ao/sess/root", "ao/sess/fix"
	cases := []struct {
		name  string
		after func(t *testing.T, repo string)
		want  string
	}{
		{"branch still exists", func(*testing.T, string) {}, prBranch},
		{"branch deleted", func(t *testing.T, repo string) { runGit(t, git, repo, "branch", "-D", prBranch) }, sessionBranch},
		{"branch checked out elsewhere", func(t *testing.T, repo string) { runGit(t, git, repo, "switch", prBranch) }, sessionBranch},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatalf("new: %v", err)
			}
			ctx := context.Background()
			cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: sessionBranch}
			info, err := ws.Create(ctx, cfg)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			runGit(t, git, info.Path, "switch", "-c", prBranch)
			runGit(t, git, info.Path, "commit", "--allow-empty", "-m", "agent work")
			if err := ws.Destroy(ctx, info); err != nil {
				t.Fatalf("destroy: %v", err)
			}
			tc.after(t, repo)

			cfg.Path, cfg.LastBranch = info.Path, prBranch
			restored, err := ws.Restore(ctx, cfg)
			if err != nil {
				t.Fatalf("restore: %v", err)
			}
			if restored.Branch != tc.want {
				t.Fatalf("restored.Branch = %q, want %q", restored.Branch, tc.want)
			}
			if got := gitOutput(t, git, restored.Path, "branch", "--show-current"); got != tc.want {
				t.Fatalf("worktree has %q checked out, want %q", got, tc.want)
			}
		})
	}
}

// A removed worktree whose branch is gone is recreated from a fresh base when
// the recorded one no longer exists, instead of failing on an invalid ref.
func TestWorkspaceIntegrationRestoreResolvesAGoneRecordedBase(t *testing.T) {
	git := requireGit(t)
	const branch = "ao/sess/root"
	for name, tc := range map[string]struct {
		baseRef, baseBranch, want string
		removeOrigin              bool
	}{
		"remote branch gone": {baseRef: "refs/remotes/origin/gone", want: "refs/remotes/origin/main"},
		"repo has no origin": {baseRef: "refs/remotes/origin/main", baseBranch: "main", want: "refs/heads/main", removeOrigin: true},
	} {
		t.Run(name, func(t *testing.T) {
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: branch}
			info, err := ws.Create(ctx, cfg)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			if err := ws.Destroy(ctx, info); err != nil {
				t.Fatalf("destroy: %v", err)
			}
			if gitOutput(t, git, repo, "branch", "--list", branch) != "" {
				runGit(t, git, repo, "branch", "-D", branch)
			}
			if tc.removeOrigin {
				runGit(t, git, repo, "remote", "remove", "origin")
			}

			cfg.Path, cfg.BaseRef, cfg.BaseBranch = info.Path, tc.baseRef, tc.baseBranch
			restored, err := ws.Restore(ctx, cfg)
			if err != nil {
				t.Fatalf("restore with recorded base %s: %v", tc.baseRef, err)
			}
			if restored.BaseRef != tc.want {
				t.Fatalf("restored.BaseRef = %q, want %q", restored.BaseRef, tc.want)
			}
			if got := gitOutput(t, git, restored.Path, "branch", "--show-current"); got != branch {
				t.Fatalf("worktree has %q checked out, want %q", got, branch)
			}
		})
	}
}

func TestWorkspaceIntegrationRestoreAfterFastForwardMerge(t *testing.T) {
	git := requireGit(t)
	const sessionBranch, topicBranch = "ao/sess/root", "feature/root"
	for name, tc := range map[string]struct{ branch, base, want string }{
		"session branch":        {sessionBranch, "", sessionBranch + "-2"},
		"branch the agent made": {topicBranch, "", sessionBranch + "-2"},
		"base branch is gone":   {sessionBranch, "release", sessionBranch},
	} {
		t.Run(name, func(t *testing.T) {
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatal(err)
			}
			ctx := context.Background()
			cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: sessionBranch}
			info, err := ws.Create(ctx, cfg)
			if err != nil {
				t.Fatal(err)
			}
			if tc.branch != sessionBranch {
				runGit(t, git, info.Path, "switch", "-c", tc.branch)
			}
			runGit(t, git, info.Path, "commit", "--allow-empty", "-m", "agent work")
			runGit(t, git, info.Path, "push", "origin", "HEAD:main", "HEAD:"+tc.branch)
			head := gitOutput(t, git, info.Path, "rev-parse", "HEAD")
			if err := ws.Destroy(ctx, info); err != nil {
				t.Fatal(err)
			}

			cfg.Path, cfg.LastBranch, cfg.BaseBranch = info.Path, tc.branch, tc.base
			cfg.MergedHeads = map[string]string{head: head}
			restored, err := ws.Restore(ctx, cfg)
			if err != nil {
				t.Fatal(err)
			}
			if got := gitOutput(t, git, restored.Path, "branch", "--show-current"); got != tc.want {
				t.Fatalf("restored on %s, want %s", got, tc.want)
			}
		})
	}
}

func TestWorkspaceIntegrationExplicitNewBranchRejectsExistingName(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "repo"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	for _, fresh := range []bool{false, true} {
		_, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "task", Branch: "main", FreshBranch: fresh, RequireNewBranch: true})
		if !errors.Is(err, ports.ErrWorkspaceBranchAlreadyExists) {
			t.Fatalf("fresh=%v, err=%v, want existing branch conflict", fresh, err)
		}
	}
	runGit(t, git, repo, "update-ref", "refs/remotes/origin/remote-only", "refs/heads/main")
	_, err = ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "task", Branch: "remote-only", RequireNewBranch: true})
	if !errors.Is(err, ports.ErrWorkspaceBranchAlreadyExists) {
		t.Fatalf("remote branch conflict = %v, want existing branch conflict", err)
	}
	if _, err := os.Stat(filepath.Join(tmp, "managed", "proj", "task")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected task worktree stat = %v, want absent", err)
	}
}

func TestWorkspaceIntegrationExplicitNewBranchRejectsChildCollision(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	runGit(t, git, childRepo, "branch", "fix/login")
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "task", Kind: domain.KindWorker, Branch: "fix/login",
		FreshBranch: true, RequireNewBranch: true, RootRepoPath: rootRepo, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo}},
	})
	if !errors.Is(err, ports.ErrWorkspaceBranchAlreadyExists) {
		t.Fatalf("child branch conflict = %v, want existing branch conflict", err)
	}
	if _, err := os.Stat(filepath.Join(tmp, "managed", "proj", "task")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected workspace stat = %v, want absent", err)
	}
}

func TestWorkspaceIntegrationCancelledPreparedAddLeavesNoWorktreeOrBranch(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "repo"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	branch := "ao/prepared-cancelled"
	path := filepath.Join(ws.managedRoot, "proj", "prepared-cancelled")
	actualRun := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		out, err := actualRun(ctx, binary, args...)
		if err == nil && strings.Contains(strings.Join(args, " "), "worktree add -b "+branch+" ") {
			return nil, context.Canceled // git succeeded immediately before cancellation surfaced
		}
		return out, err
	}
	_, err = ws.Create(context.Background(), ports.WorkspaceConfig{
		ProjectID: "proj", SessionID: "prepared-cancelled", Kind: domain.KindWorker,
		Branch: branch, FreshBranch: true, BaseBranch: "main",
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Create error = %v, want cancellation", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled worktree remains at %q: %v", path, err)
	}
	if output, err := exec.Command(git, "-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/"+branch).CombinedOutput(); err == nil {
		t.Fatalf("cancelled branch remains: %s", output)
	}
}

func TestWorkspaceIntegrationCancelledPreparedAddPreservesUnregisteredPartialDirectory(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "repo"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	branch := "ao/partial"
	path := filepath.Join(ws.managedRoot, "proj", "partial")
	actualRun := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), "worktree add -b "+branch+" ") {
			if err := os.MkdirAll(path, 0o755); err != nil {
				return nil, err
			}
			if err := os.WriteFile(filepath.Join(path, "partial.txt"), []byte("keep this\n"), 0o644); err != nil {
				return nil, err
			}
			seed := gitOutput(t, git, repo, "rev-parse", "main")
			runGit(t, git, repo, "update-ref", "refs/heads/"+branch, seed)
			return nil, context.Canceled
		}
		return actualRun(ctx, binary, args...)
	}
	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{
		ProjectID: "proj", SessionID: "partial", Kind: domain.KindWorker,
		Branch: branch, FreshBranch: true, BaseBranch: "main",
	})
	if !errors.Is(err, ports.ErrWorkspaceDirty) || info.Path != path || info.BaseSHA == "" {
		t.Fatalf("partial create = (%+v, %v), want preserved path and creation SHA", info, err)
	}
	if err := ws.Destroy(context.Background(), info); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("Destroy unregistered partial worktree = %v, want preservation", err)
	}
	if _, err := os.Stat(filepath.Join(path, "partial.txt")); err != nil {
		t.Fatalf("partial user file disappeared: %v", err)
	}
	if err := os.Remove(filepath.Join(path, "partial.txt")); err != nil {
		t.Fatal(err)
	}
	if err := ws.Destroy(context.Background(), info); err != nil {
		t.Fatal(err)
	}
	if err := ws.DeletePreparedBranch(context.Background(), info); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cleaned partial directory still exists: %v", err)
	}
}

func TestWorkspaceIntegrationWorkspaceProjectUsesResolvedNonOriginSeed(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	branch := "ao/seeded"
	runGit(t, git, childRepo, "remote", "rename", "origin", "upstream")
	runGit(t, git, childRepo, "checkout", "-b", "seed-source")
	if err := os.WriteFile(filepath.Join(childRepo, "seed.txt"), []byte("from upstream\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, childRepo, "add", "seed.txt")
	runGit(t, git, childRepo, "commit", "-m", "seed requested branch")
	wantSeed := gitOutput(t, git, childRepo, "rev-parse", "HEAD")
	runGit(t, git, childRepo, "update-ref", "refs/remotes/upstream/"+branch, wantSeed)
	runGit(t, git, childRepo, "checkout", "main")
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "seeded", Kind: domain.KindWorker, Branch: branch,
		RootRepoPath: rootRepo, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ws.DestroyWorkspaceProject(context.Background(), info) }()
	if got := gitOutput(t, git, info.Worktrees[1].Path, "rev-parse", "HEAD"); got != wantSeed {
		t.Fatalf("child HEAD = %q, want pre-resolved upstream seed %q", got, wantSeed)
	}
}

func TestWorkspaceIntegrationWorkspaceProjectSharesOneRemoteResolutionBudget(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}

	var fetchDeadlines []time.Time
	var fetchMu sync.Mutex
	actualRun := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if len(args) >= 3 && args[0] == "-C" && args[2] == "fetch" {
			deadline, ok := ctx.Deadline()
			if !ok {
				t.Error("workspace project fetch has no shared deadline")
			}
			fetchMu.Lock()
			fetchDeadlines = append(fetchDeadlines, deadline)
			fetchMu.Unlock()
			time.Sleep(10 * time.Millisecond)
			return nil, nil
		}
		return actualRun(ctx, binary, args...)
	}

	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "shared-budget", Kind: domain.KindWorker,
		Branch: "ao/shared-budget", RootRepoPath: rootRepo, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{
			Name: "api", RelativePath: "api", RepoPath: childRepo, BaseBranch: "main",
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ws.DestroyWorkspaceProject(context.Background(), info) }()

	if len(fetchDeadlines) != 2 {
		t.Fatalf("fetch deadlines = %d, want root and child fetches", len(fetchDeadlines))
	}
	if !fetchDeadlines[0].Equal(fetchDeadlines[1]) {
		t.Fatalf("fetch deadlines differ: root %s, child %s", fetchDeadlines[0], fetchDeadlines[1])
	}
}

func TestWorkspaceIntegrationWorkspaceProjectSuppliedRootBaseRefSkipsFetch(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "repo"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}

	fetches := 0
	actualRun := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if len(args) >= 3 && args[0] == "-C" && args[2] == "fetch" {
			fetches++
		}
		return actualRun(ctx, binary, args...)
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "provided-base", Kind: domain.KindWorker,
		Branch: "ao/provided-base", RootRepoPath: repo, BaseBranch: "main",
		BaseRef: "refs/remotes/origin/main",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ws.DestroyWorkspaceProject(context.Background(), info) }()

	if fetches != 0 {
		t.Fatalf("root fetches = %d, want none when BaseRef is supplied", fetches)
	}
}

func TestWorkspaceIntegrationRecoveredPreparedBranchWithoutDurableSHAIsPreserved(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "prepared", Kind: domain.KindWorker,
		Branch: "ao/prepared", FreshBranch: true, RootRepoPath: rootRepo, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo, BaseBranch: "main"}},
	}
	first, err := ws.CreateWorkspaceProject(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	child := first.Worktrees[1]
	if child.CreationSHA == "" || child.CreationSHA != child.BaseSHA {
		t.Fatalf("initial child creation SHA = %q, diff base = %q", child.CreationSHA, child.BaseSHA)
	}
	if err := ws.forceDestroyPath(context.Background(), child.RepoPath, child.Path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(childRepo, "later.txt"), []byte("later\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, childRepo, "add", "later.txt")
	runGit(t, git, childRepo, "commit", "-m", "advance default after interrupted preparation")
	runGit(t, git, childRepo, "push", "origin", "main")
	second, err := ws.CreateWorkspaceProject(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	recoveredChild := second.Worktrees[1]
	if recoveredChild.CreationSHA != "" {
		t.Fatalf("recovered creation SHA = %q, want unknown without a durable record", recoveredChild.CreationSHA)
	}
	if recoveredChild.BaseSHA == child.BaseSHA {
		t.Fatalf("recovered comparison base did not advance: %+v", recoveredChild)
	}
	if err := ws.DestroyWorkspaceProject(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	for _, row := range second.Worktrees {
		if err := ws.DeletePreparedBranch(context.Background(), ports.WorkspaceInfo{
			Branch: row.Branch, BaseSHA: row.CreationSHA, RepoPath: row.RepoPath, ProjectID: row.ProjectID,
		}); err != nil {
			t.Fatal(err)
		}
		if output, err := exec.Command(git, "-C", row.RepoPath, "show-ref", "--verify", "--quiet", "refs/heads/"+row.Branch).CombinedOutput(); err != nil {
			t.Fatalf("recovered branch %q was deleted without proof of its creation SHA: %v: %s", row.Branch, err, output)
		}
	}
}

func TestWorkspaceIntegrationCancelledPreparedChildAddRollsBackEveryRepo(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	branch := "ao/prepared-cancelled-child"
	actualRun := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		out, err := actualRun(ctx, binary, args...)
		if err == nil && strings.Contains(strings.Join(args, " "), "worktree add -b "+branch+" ") && strings.Contains(strings.Join(args, " "), childRepo) {
			return nil, context.Canceled
		}
		return out, err
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "prepared-child", Kind: domain.KindWorker,
		Branch: branch, FreshBranch: true, RootRepoPath: rootRepo, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo, BaseBranch: "main"}},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("create error = %v, want cancellation", err)
	}
	if len(info.Worktrees) != 0 {
		t.Fatalf("clean rollback returned live worktrees: %+v", info.Worktrees)
	}
	for _, repo := range []string{rootRepo, childRepo} {
		if output, err := exec.Command(git, "-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/"+branch).CombinedOutput(); err == nil {
			t.Fatalf("prepared branch remains in %q: %s", repo, output)
		}
	}
}

func TestWorkspaceIntegrationCancelledPreparedChildPreservesDirtyPartial(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	// The parent can appear clean even while an ignored nested worktree holds
	// uncommitted user files. Its teardown must never follow a failed child.
	if err := os.WriteFile(filepath.Join(rootRepo, ".gitignore"), []byte("api/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, rootRepo, "add", ".gitignore")
	runGit(t, git, rootRepo, "commit", "-m", "ignore child checkout")
	runGit(t, git, rootRepo, "push", "origin", "HEAD:main")
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	branch := "ao/prepared-dirty-child"
	actualRun := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		out, err := actualRun(ctx, binary, args...)
		joined := strings.Join(args, " ")
		if err == nil && strings.Contains(joined, "worktree add -b "+branch+" ") && strings.Contains(joined, childRepo) {
			path := filepath.Join(ws.managedRoot, "proj", "prepared-child", "api")
			if err := os.WriteFile(filepath.Join(path, "user.txt"), []byte("keep\n"), 0o644); err != nil {
				return nil, err
			}
			return nil, context.Canceled
		}
		return out, err
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "prepared-child", Kind: domain.KindWorker,
		Branch: branch, FreshBranch: true, RootRepoPath: rootRepo, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo, BaseBranch: "main"}},
	})
	if !errors.Is(err, ports.ErrWorkspaceDirty) || len(info.Worktrees) != 2 || info.Worktrees[1].RepoName != "api" {
		t.Fatalf("dirty child rollback = (%+v, %v), want root and dirty child preserved", info, err)
	}
	if _, err := os.Stat(filepath.Join(info.Worktrees[1].Path, "user.txt")); err != nil {
		t.Fatalf("dirty child contents lost: %v", err)
	}
	if _, err := os.Stat(info.Worktrees[0].Path); err != nil {
		t.Fatalf("parent worktree removed after dirty child rollback: %v", err)
	}
	if info.Worktrees[1].CreationSHA == "" {
		t.Fatal("preserved child lost creation SHA cleanup fence")
	}
}

func TestWorkspaceIntegrationWorkspaceProjectFailedRepoRemovesItsSiblings(t *testing.T) {
	git := requireGit(t)
	for _, fresh := range []bool{false, true} {
		tmp := t.TempDir()
		rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
		apiRepo := setupOriginClone(t, git, filepath.Join(tmp, "api"))
		webRepo := setupOriginClone(t, git, filepath.Join(tmp, "web"))
		ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
		if err != nil {
			t.Fatal(err)
		}
		actualRun := ws.run
		ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
			joined := strings.Join(args, " ")
			if strings.Contains(joined, "worktree add") && strings.Contains(joined, apiRepo) {
				return nil, errors.New("add refused")
			}
			return actualRun(ctx, binary, args...)
		}

		_, err = ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
			ProjectID: "proj", SessionID: "half-built", Kind: domain.KindWorker,
			Branch: "ao/half-built", FreshBranch: fresh, RootRepoPath: rootRepo, BaseBranch: "main",
			Repos: []ports.WorkspaceProjectRepoConfig{
				{Name: "api", RelativePath: "api", RepoPath: apiRepo, BaseBranch: "main"},
				{Name: "web", RelativePath: "web", RepoPath: webRepo, BaseBranch: "main"},
			},
		})
		if err == nil {
			t.Fatalf("fresh=%v: create succeeded with a refused repository", fresh)
		}
		for _, repo := range []string{rootRepo, webRepo} {
			if list := gitOutput(t, git, repo, "worktree", "list", "--porcelain"); strings.Contains(list, "half-built") {
				t.Fatalf("fresh=%v: worktree left behind in %s:\n%s", fresh, repo, list)
			}
		}
	}
}

func TestWorkspaceIntegrationMixedWorkspaceContentReachesEverySessionKind(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	if err := os.MkdirAll(filepath.Join(rootRepo, "docs"), 0o755); err != nil {
		t.Fatalf("create ordinary folder: %v", err)
	}
	if err := os.WriteFile(filepath.Join(rootRepo, "docs", "guide.md"), []byte("workspace guide\n"), 0o644); err != nil {
		t.Fatalf("write ordinary workspace file: %v", err)
	}
	runGit(t, git, rootRepo, "add", "docs/guide.md")
	runGit(t, git, rootRepo, "commit", "-m", "add workspace docs")
	runGit(t, git, rootRepo, "push", "origin", "HEAD:main")

	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"),
		RepoResolver: StaticRepoResolver{"proj": rootRepo},
	})
	if err != nil {
		t.Fatalf("new: %v", err)
	}

	for _, kind := range []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator} {
		t.Run(string(kind), func(t *testing.T) {
			info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
				ProjectID: "proj", SessionID: domain.SessionID("mixed-" + kind), Kind: kind, Branch: "ao/mixed-" + string(kind),
				RootRepoPath: rootRepo,
				Repos: []ports.WorkspaceProjectRepoConfig{{
					Name: "api", RelativePath: "services/api", RepoPath: childRepo,
				}},
			})
			if err != nil {
				t.Fatalf("create mixed workspace: %v", err)
			}
			t.Cleanup(func() {
				if err := ws.DestroyWorkspaceProject(context.Background(), info); err != nil {
					t.Errorf("destroy mixed workspace: %v", err)
				}
			})
			for _, want := range []string{"docs/guide.md", "services/api/README.md"} {
				if _, err := os.Stat(filepath.Join(info.Root.Path, filepath.FromSlash(want))); err != nil {
					t.Errorf("%s session missing %s: %v", kind, want, err)
				}
			}
		})
	}
}

func TestWorkspaceIntegrationRestoreExistingBranchDoesNotResolveDefault(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{
		Binary:       git,
		ManagedRoot:  filepath.Join(tmp, "managed"),
		RepoResolver: StaticRepoResolver{"proj": repo},
	})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/resume"}
	created, err := ws.Create(ctx, cfg)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := ws.Destroy(ctx, created); err != nil {
		t.Fatalf("destroy: %v", err)
	}

	// Simulate restoring after the repository's authoritative remote metadata
	// became unavailable. The session branch still exists locally, so restore
	// only needs to reattach it and must not attempt automatic default
	// resolution again.
	runGit(t, git, repo, "remote", "remove", "origin")
	_, err = ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "probe", Branch: "feature/new"})
	if !errors.Is(err, ports.ErrWorkspaceDefaultBranchUnresolved) {
		t.Fatalf("Create without remote metadata error = %v, want ErrWorkspaceDefaultBranchUnresolved", err)
	}

	cfg.Path = created.Path
	cfg.BaseRef = created.BaseRef
	restored, err := ws.Restore(ctx, cfg)
	if err != nil {
		t.Fatalf("restore existing session branch: %v", err)
	}
	if restored.Path != created.Path || restored.Branch != created.Branch || restored.BaseRef != created.BaseRef {
		t.Fatalf("restored = %#v, want path %q branch %q base ref %q", restored, created.Path, created.Branch, created.BaseRef)
	}
	if got := gitOutput(t, git, restored.Path, "rev-parse", "--abbrev-ref", "HEAD"); got != created.Branch {
		t.Fatalf("restored branch = %q, want %q", got, created.Branch)
	}
}

// TestWorkspaceIntegrationEnablesPerWorktreeConfig verifies the isolation
// prerequisite for worker instructions: a setting written with Git's explicit
// --worktree scope is visible only in the linked session worktree, not the
// human checkout's shared config.
func TestWorkspaceIntegrationEnablesPerWorktreeConfig(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}

	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/config"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	defer func() { _ = ws.Destroy(context.Background(), info) }()

	if got := strings.TrimSpace(string(outputGit(t, git, repo, "config", "--get", "extensions.worktreeConfig"))); got != "true" {
		t.Fatalf("extensions.worktreeConfig = %q, want true", got)
	}
	runGit(t, git, info.Path, "config", "--worktree", "ao.worker-setting", "session-only")
	if got := strings.TrimSpace(string(outputGit(t, git, info.Path, "config", "--get", "ao.worker-setting"))); got != "session-only" {
		t.Fatalf("worktree setting = %q, want session-only", got)
	}
	if _, err := exec.Command(git, "-C", repo, "config", "--get", "ao.worker-setting").Output(); err == nil {
		t.Fatal("worktree-scoped setting leaked into the human checkout")
	}
}

func TestWorkspaceIntegrationDestroyRefusesLockedWorktree(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/lock"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, repo, "worktree", "lock", info.Path)

	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceLocked) {
		t.Fatalf("destroy locked error = %v, want ports.ErrWorkspaceLocked", err)
	}
	if _, statErr := os.Stat(filepath.Join(info.Path, "README.md")); statErr != nil {
		t.Fatalf("locked worktree was not preserved: %v", statErr)
	}

	runGit(t, git, repo, "worktree", "unlock", info.Path)
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy after unlock: %v", err)
	}
}

// TestWorkspaceIntegrationDestroyDirtyWorktree proves the two halves of the
// dirty-teardown contract against real git:
//
//  1. A worktree whose only untracked files are covered by a self-ignoring
//     .gitignore (the shape agent adapters install for their hook files) is
//     clean in git's eyes, so Destroy succeeds without --force.
//  2. Real uncommitted work makes Destroy refuse with ports.ErrWorkspaceDirty
//     and preserves the worktree.
func TestWorkspaceIntegrationDestroyDirtyWorktree(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/dirty"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}

	// AO-managed hook files behind a self-ignoring .gitignore: invisible to git
	// status, so they must not block teardown.
	hookDir := filepath.Join(info.Path, ".codex")
	if err := os.MkdirAll(hookDir, 0o750); err != nil {
		t.Fatalf("mkdir hook dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(hookDir, "hooks.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatalf("write hooks.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(hookDir, ".gitignore"), []byte(".gitignore\nhooks.json\n"), 0o600); err != nil {
		t.Fatalf("write .gitignore: %v", err)
	}

	// Real agent work must keep blocking teardown, typed as ErrWorkspaceDirty.
	wip := filepath.Join(info.Path, "wip.txt")
	if err := os.WriteFile(wip, []byte("uncommitted\n"), 0o600); err != nil {
		t.Fatalf("write wip: %v", err)
	}
	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy dirty error = %v, want ports.ErrWorkspaceDirty", err)
	}
	if _, statErr := os.Stat(wip); statErr != nil {
		t.Fatalf("dirty worktree was not preserved: %v", statErr)
	}

	// With the real work gone, only the ignored AO files remain — git considers
	// the worktree clean and Destroy succeeds without --force.
	if err := os.Remove(wip); err != nil {
		t.Fatalf("remove wip: %v", err)
	}
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy with ignored-only files: %v", err)
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("path after destroy stat err = %v, want not exist", err)
	}
}

func TestWorkspaceIntegrationDestroyWorktreeWithCheckedOutSubmodule(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo, _, _ := setupOriginCloneWithSubmodule(t, git, tmp)
	// Hide submodule content from the default status view; Destroy must still
	// see it and refuse instead of deleting over uncommitted work.
	runGit(t, git, repo, "config", "submodule.sm.ignore", "all")

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/submodule"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, info.Path, "-c", "protocol.file.allow=always", "submodule", "update", "--init")
	if _, err := os.Stat(filepath.Join(info.Path, "sm", "SUB.md")); err != nil {
		t.Fatalf("submodule not checked out: %v", err)
	}

	// Uncommitted submodule work must keep blocking teardown; the pre-flight
	// and post-move probes both catch this before deleting the tree.
	dirty := filepath.Join(info.Path, "sm", "wip.txt")
	if err := os.WriteFile(dirty, []byte("uncommitted\n"), 0o600); err != nil {
		t.Fatalf("write submodule wip: %v", err)
	}
	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy dirty submodule error = %v, want ports.ErrWorkspaceDirty", err)
	}
	if _, statErr := os.Stat(dirty); statErr != nil {
		t.Fatalf("dirty submodule work was not preserved: %v", statErr)
	}

	// A clean checked-out submodule used to make `git worktree remove` refuse
	// because the index still carried gitlinks. Destroy probes the moved
	// worktree directly and reclaims it without --force.
	if err := os.Remove(dirty); err != nil {
		t.Fatalf("remove submodule wip: %v", err)
	}
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy with checked-out submodule: %v", err)
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("path after destroy stat err = %v, want not exist", err)
	}
}

func TestWorkspaceIntegrationWorktreeDirtyDetectsNestedWriteAfterRename(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo, _, _ := setupOriginCloneWithNestedSubmodule(t, git, tmp)

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "nested", Branch: "feature/nested"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, info.Path, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive")

	if err := ws.preflightSubmodules(ctx, info.Path); err != nil {
		t.Fatalf("preflightSubmodules: %v", err)
	}
	discarded, moved := ws.discard(info.Path)
	if !moved {
		t.Fatal("discard did not move the worktree")
	}
	defer ws.undiscard(discarded, info.Path)
	submodules, err := ws.populatedSubmodules(ctx, discarded, info.Path)
	if err != nil {
		t.Fatalf("populatedSubmodules: %v", err)
	}
	if len(submodules) != 2 {
		t.Fatalf("discovered %d submodules, want 2 (sm and sm/nested)", len(submodules))
	}
	if reason, dirty, conclusive := ws.worktreeDirty(ctx, discarded, submodules); reason != "" || dirty || !conclusive {
		t.Fatalf("clean moved worktree = reason %q, dirty %v, conclusive %v; want clean, conclusive", reason, dirty, conclusive)
	}

	wip := filepath.Join(discarded, "sm", "nested", "WIP.txt")
	if err := os.WriteFile(wip, []byte("late write\n"), 0o600); err != nil {
		t.Fatalf("write nested wip: %v", err)
	}
	if reason, dirty, conclusive := ws.worktreeDirty(ctx, discarded, submodules); !dirty || !conclusive || !strings.Contains(reason, `submodule "sm/nested"`) {
		t.Fatalf("nested write = reason %q, dirty %v, conclusive %v; want dirty nested submodule, conclusive", reason, dirty, conclusive)
	}
	if err := os.Remove(wip); err != nil {
		t.Fatalf("remove nested wip: %v", err)
	}
	ws.undiscard(discarded, info.Path)
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy: %v", err)
	}
}

func TestWorkspaceIntegrationDestroyOrchestratorWorktreeWithSubmodules(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo, _, _ := setupOriginCloneWithNestedSubmodule(t, git, tmp)

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{
		ProjectID: "proj",
		SessionID: "orch-sm",
		Kind:      "orchestrator",
		Branch:    "ao/proj-orch-sm",
	})
	if err != nil {
		t.Fatalf("create orchestrator worktree: %v", err)
	}
	if !strings.Contains(filepath.ToSlash(info.Path), "/orchestrator/") {
		t.Fatalf("orchestrator worktree path = %q, want /orchestrator/ layout", info.Path)
	}
	runGit(t, git, info.Path, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive")

	dirty := filepath.Join(info.Path, "sm", "nested", "WIP.txt")
	if err := os.WriteFile(dirty, []byte("unsaved\n"), 0o600); err != nil {
		t.Fatalf("write dirty submodule file: %v", err)
	}
	if err := ws.Destroy(ctx, info); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy dirty orchestrator submodule = %v, want ports.ErrWorkspaceDirty", err)
	}
	if _, err := os.Stat(dirty); err != nil {
		t.Fatalf("dirty file lost after refused destroy: %v", err)
	}

	if err := os.Remove(dirty); err != nil {
		t.Fatalf("remove dirty file: %v", err)
	}
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy clean orchestrator worktree with submodules: %v", err)
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("orchestrator worktree still exists after destroy: %v", err)
	}
	if list := gitOutput(t, git, repo, "worktree", "list", "--porcelain"); strings.Contains(list, info.Path) {
		t.Fatalf("orchestrator worktree still registered after destroy:\n%s", list)
	}
}

func TestWorkspaceIntegrationDestroyRefusesUnpushedSubmoduleCommitAndStash(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo, _, _ := setupOriginCloneWithSubmodule(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-unpushed", Branch: "feature/unpushed-sm"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, info.Path, "-c", "protocol.file.allow=always", "submodule", "update", "--init")

	smDir := filepath.Join(info.Path, "sm")
	runGit(t, git, smDir, "config", "user.email", "ao@example.com")
	runGit(t, git, smDir, "config", "user.name", "Ao Agents")
	runGit(t, git, info.Path, "config", "user.email", "ao@example.com")
	runGit(t, git, info.Path, "config", "user.name", "Ao Agents")

	// 1. Unpushed commit inside the submodule, with the superproject gitlink
	// bumped and committed so status and HEAD==gitlink both look clean.
	unpushedFile := filepath.Join(smDir, "unpushed.txt")
	if err := os.WriteFile(unpushedFile, []byte("local commit\n"), 0o600); err != nil {
		t.Fatalf("write unpushed file: %v", err)
	}
	runGit(t, git, smDir, "add", "unpushed.txt")
	runGit(t, git, smDir, "commit", "-m", "unpushed submodule commit")
	runGit(t, git, info.Path, "add", "sm")
	runGit(t, git, info.Path, "commit", "-m", "bump gitlink")

	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy unpushed submodule commit = %v, want ports.ErrWorkspaceDirty", err)
	}
	if !strings.Contains(err.Error(), `submodule "sm" has unpushed commits`) {
		t.Fatalf("destroy unpushed submodule error = %q, want submodule name and unpushed commits reason", err.Error())
	}
	if _, statErr := os.Stat(unpushedFile); statErr != nil {
		t.Fatalf("unpushed submodule commit work was lost: %v", statErr)
	}

	// 2. Reset superproject and submodule back to the pushed commit. The local
	// commit is now reachable only from the submodule HEAD reflog; Destroy must
	// still refuse so prune cannot delete it.
	runGit(t, git, info.Path, "reset", "--hard", "HEAD~1")
	runGit(t, git, smDir, "reset", "--hard", "origin/HEAD")
	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy reflog-only submodule commit = %v, want ports.ErrWorkspaceDirty", err)
	}
	if !strings.Contains(err.Error(), `submodule "sm" has unpushed commits`) {
		t.Fatalf("destroy reflog-only submodule error = %q, want submodule name and unpushed commits reason", err.Error())
	}

	// 3. Leave a stash inside the submodule (after expiring reflogs so the
	// stash check itself triggers the refusal).
	runGit(t, git, smDir, "reflog", "expire", "--expire=now", "--all")
	if err := os.WriteFile(filepath.Join(smDir, "stashed.txt"), []byte("stash me\n"), 0o600); err != nil {
		t.Fatalf("write stashed file: %v", err)
	}
	runGit(t, git, smDir, "stash", "push", "-u", "-m", "submodule wip")

	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy submodule with stash = %v, want ports.ErrWorkspaceDirty", err)
	}
	if !strings.Contains(err.Error(), `submodule "sm" has stashed changes`) {
		t.Fatalf("destroy submodule stash error = %q, want submodule name and stashed changes reason", err.Error())
	}
	stashOut, stashErr := exec.Command(git, "-C", smDir, "stash", "list").Output()
	if stashErr != nil {
		t.Fatalf("stash list: %v", stashErr)
	}
	if !strings.Contains(string(stashOut), "submodule wip") {
		t.Fatalf("submodule stash was lost: %q", string(stashOut))
	}
}

func TestWorkspaceIntegrationDestroySubmoduleWithOffBranchUpstreamTag(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo, _, _ := setupOriginCloneWithSubmodule(t, git, tmp)

	// Tag a commit on a side branch in the submodule upstream, then delete the
	// branch so the fetched tag is not reachable from any remote-tracking branch.
	sub := filepath.Join(tmp, "sub")
	runGit(t, git, sub, "checkout", "-b", "release-side")
	if err := os.WriteFile(filepath.Join(sub, "RELEASE.md"), []byte("release\n"), 0o600); err != nil {
		t.Fatalf("write release file: %v", err)
	}
	runGit(t, git, sub, "add", "RELEASE.md")
	runGit(t, git, sub, "commit", "-m", "off-branch release commit")
	runGit(t, git, sub, "tag", "v1.0.0-off-branch")
	runGit(t, git, sub, "checkout", "-")
	runGit(t, git, sub, "branch", "-D", "release-side")

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-off-branch-tag", Branch: "feature/off-branch-tag"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, info.Path, "-c", "protocol.file.allow=always", "submodule", "update", "--init")

	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy clean worktree with off-branch upstream submodule tag = %v, want nil", err)
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worktree still exists after destroy: %v", err)
	}
	if list := gitOutput(t, git, repo, "worktree", "list", "--porcelain"); strings.Contains(list, info.Path) {
		t.Fatalf("worktree still registered after destroy:\n%s", list)
	}
}

func TestWorkspaceIntegrationDestroyDetectsUndeclaredGitlinkDirty(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo, _, _ := setupOriginCloneWithSubmodule(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-embedded", Branch: "feature/embedded"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, info.Path, "-c", "protocol.file.allow=always", "submodule", "update", "--init")

	// Add an undeclared gitlink (not listed in .gitmodules) and populate it.
	embedded := filepath.Join(info.Path, "embedded")
	run(t, git, "init", embedded)
	runGit(t, git, embedded, "config", "user.email", "ao@example.com")
	runGit(t, git, embedded, "config", "user.name", "Ao Agents")
	if err := os.WriteFile(filepath.Join(embedded, "E.md"), []byte("seed\n"), 0o600); err != nil {
		t.Fatalf("write embedded seed: %v", err)
	}
	runGit(t, git, embedded, "add", "E.md")
	runGit(t, git, embedded, "commit", "-m", "embedded seed")
	embeddedHead, headErr := exec.Command(git, "-C", embedded, "rev-parse", "HEAD").Output()
	if headErr != nil {
		t.Fatalf("rev-parse embedded HEAD: %v", headErr)
	}
	embeddedSHA := strings.TrimSpace(string(embeddedHead))
	runGit(t, git, info.Path, "config", "user.email", "ao@example.com")
	runGit(t, git, info.Path, "config", "user.name", "Ao Agents")
	runGit(t, git, info.Path, "update-index", "--add", "--cacheinfo", "160000,"+embeddedSHA+",embedded")
	runGit(t, git, info.Path, "commit", "-m", "add undeclared gitlink")

	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy undeclared gitlink with unpushed commit = %v, want ports.ErrWorkspaceDirty", err)
	}
	if _, statErr := os.Stat(filepath.Join(embedded, "E.md")); statErr != nil {
		t.Fatalf("undeclared gitlink work was lost: %v", statErr)
	}
}

func TestWorkspaceIntegrationDestroySubmoduleKeepsSiblingWorktreeUsable(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo, oldTip, newTip := setupOriginCloneWithSubmodule(t, git, tmp)
	// Destroy must not perturb the shared submodule config, including entries
	// deinit used to unset and a valueless boolean that matters under
	// submodule.active=not-sm.
	runGit(t, git, repo, "config", "submodule.sm.update", "checkout")
	runGit(t, git, repo, "config", "submodule.active", "not-sm")
	runGit(t, git, repo, "config", "--unset-all", "submodule.sm.active")
	configPath := filepath.Join(repo, ".git", "config")
	configBytes, err := os.ReadFile(configPath)
	if err != nil {
		t.Fatalf("read repo config: %v", err)
	}
	configBytes = append(configBytes, []byte("\n[submodule \"sm\"]\n\tactive\n")...)
	if err := os.WriteFile(configPath, configBytes, 0o600); err != nil {
		t.Fatalf("write repo config: %v", err)
	}

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	first, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "first", Branch: "feature/first"})
	if err != nil {
		t.Fatalf("create first: %v", err)
	}
	second, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "second", Branch: "feature/second"})
	if err != nil {
		t.Fatalf("create second: %v", err)
	}
	for _, info := range []ports.WorkspaceInfo{first, second} {
		runGit(t, git, info.Path, "-c", "protocol.file.allow=always", "submodule", "update", "--init")
	}
	// Park the surviving worktree on an older submodule commit so a later
	// update has to move it back to the indexed tip.
	runGit(t, git, filepath.Join(second.Path, "sm"), "checkout", oldTip)

	if err := ws.Destroy(ctx, first); err != nil {
		t.Fatalf("destroy first: %v", err)
	}
	if got := gitOutput(t, git, repo, "config", "--get", "submodule.sm.update"); got != "checkout" {
		t.Fatalf("shared submodule update config = %q, want checkout", got)
	}
	if got := gitOutput(t, git, repo, "config", "--get", "--bool", "submodule.sm.active"); got != "true" {
		t.Fatalf("shared submodule active config = %q, want true", got)
	}
	runGit(t, git, second.Path, "-c", "protocol.file.allow=always", "submodule", "update")
	if got := gitOutput(t, git, filepath.Join(second.Path, "sm"), "rev-parse", "HEAD"); got != newTip {
		t.Fatalf("surviving worktree submodule HEAD = %s, want %s", got, newTip)
	}
	if err := ws.Destroy(ctx, second); err != nil {
		t.Fatalf("destroy second: %v", err)
	}
}

func TestWorkspaceIntegrationDestroyLockedWorktreeKeepsSubmodules(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo, _, _ := setupOriginCloneWithSubmodule(t, git, tmp)

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "locked", Branch: "feature/locked"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, info.Path, "-c", "protocol.file.allow=always", "submodule", "update", "--init")
	runGit(t, git, repo, "worktree", "lock", info.Path)

	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceLocked) {
		t.Fatalf("destroy locked worktree error = %v, want ports.ErrWorkspaceLocked", err)
	}
	if _, statErr := os.Stat(filepath.Join(info.Path, "sm", "SUB.md")); statErr != nil {
		t.Fatalf("locked worktree submodule was modified: %v", statErr)
	}

	runGit(t, git, repo, "worktree", "unlock", info.Path)
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy after unlock: %v", err)
	}
}

func TestWorkspaceIntegrationDestroyDeletesOnlyThatSessionsFileSnapshots(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	ended, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/ended"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	dirty, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-2", Branch: "feature/dirty"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := filesnapshot.Capture(ctx, ended.Path, filesnapshot.Ref("sess", "turn-1"), filesnapshot.Ref("sess", "turn-2")); err != nil {
		t.Fatalf("capture: %v", err)
	}
	if err := filesnapshot.Capture(ctx, dirty.Path, filesnapshot.Ref("sess-2", "turn-1")); err != nil {
		t.Fatalf("capture: %v", err)
	}

	if err := ws.Destroy(ctx, ended); err != nil {
		t.Fatalf("destroy: %v", err)
	}
	// A refused teardown keeps the session, so it keeps its snapshots too.
	if err := os.WriteFile(filepath.Join(dirty.Path, "wip.txt"), []byte("uncommitted\n"), 0o600); err != nil {
		t.Fatalf("write wip: %v", err)
	}
	if err := ws.Destroy(ctx, dirty); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy dirty = %v, want ports.ErrWorkspaceDirty", err)
	}

	if got := gitOutput(t, git, repo, "for-each-ref", "--format=%(refname)", "refs/ao/snapshots/"); got != filesnapshot.Ref("sess-2", "turn-1") {
		t.Fatalf("snapshot refs = %q, want only the surviving session's", got)
	}
}

// A session whose worktree went without a Destroy, such as one removed by hand,
// loses its snapshots the next time a worktree of the repository is created.
func TestWorkspaceIntegrationCreateDeletesFileSnapshotsOfWorktreesThatAreGone(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	live, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/live"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	gone, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-2", Branch: "feature/gone"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := filesnapshot.Capture(ctx, live.Path, filesnapshot.Ref("sess", "turn-1")); err != nil {
		t.Fatalf("capture: %v", err)
	}
	if err := filesnapshot.Capture(ctx, gone.Path, filesnapshot.Ref("sess-2", "turn-1")); err != nil {
		t.Fatalf("capture: %v", err)
	}
	gitOutput(t, git, repo, "worktree", "remove", "--force", gone.Path)

	if _, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-3", Branch: "feature/next"}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if got := gitOutput(t, git, repo, "for-each-ref", "--format=%(refname)", "refs/ao/snapshots/"); got != filesnapshot.Ref("sess", "turn-1") {
		t.Fatalf("snapshot refs = %q, want only the session whose worktree remains", got)
	}
}

// TestWorkspaceIntegrationRestoreRecreatesSiblingsIndependently is the
// real-git regression test for the sibling-registration-wipe finding on
// pruneIfWorktreeDirMissing (PR #3098 review, illegalcall): two sessions in
// the SAME repo each have their worktree directory deleted out of band (their
// git registrations survive, exactly the #2775 shape). Restoring the first
// must not touch the second's registration.
//
// Verified against real git before the fix: with two worktrees on distinct
// branches both missing their directories, a single `git worktree prune`
// removed BOTH stale registrations at once. So restoring session A pruned
// session B's registration as a side effect, and session B's later Restore
// then found no record and fell back to whatever branch its caller passed
// instead of the branch it was actually on: the exact "recreated on the
// wrong branch" bug recreateBranch exists to prevent, reintroduced for every
// sibling session that never asked to be touched by A's restore.
func TestWorkspaceIntegrationRestoreRecreatesSiblingsIndependently(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()

	infoA, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-a", Branch: "child-a"})
	if err != nil {
		t.Fatalf("create A: %v", err)
	}
	infoB, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-b", Branch: "child-b"})
	if err != nil {
		t.Fatalf("create B: %v", err)
	}

	// Simulate the out-of-band deletion #2775 hit: the directory is gone, the
	// git registration (and, in production, AO's DB row) is not.
	if err := os.RemoveAll(infoA.Path); err != nil {
		t.Fatalf("remove A dir: %v", err)
	}
	if err := os.RemoveAll(infoB.Path); err != nil {
		t.Fatalf("remove B dir: %v", err)
	}

	// cfg.Branch is deliberately wrong for both restores: if either recreates
	// on cfg.Branch instead of its own registration's branch, this test
	// catches it (same shape as TestRestoreRecreatesOnRegisteredBranchNotCfgBranch,
	// but against real git instead of the fake runner, since this bug lives in
	// git's own prune semantics).
	restoredA, err := ws.Restore(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-a", Branch: "wrong-branch-a", Path: infoA.Path})
	if err != nil {
		t.Fatalf("restore A: %v", err)
	}
	if restoredA.Branch != "child-a" {
		t.Fatalf("restored A branch = %q, want child-a", restoredA.Branch)
	}

	// The finding's assertion: B's registration must have survived A's restore.
	restoredB, err := ws.Restore(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-b", Branch: "wrong-branch-b", Path: infoB.Path})
	if err != nil {
		t.Fatalf("restore B: %v", err)
	}
	if restoredB.Branch != "child-b" {
		t.Fatalf("restored B branch = %q, want child-b (A's restore must not have wiped B's registration)", restoredB.Branch)
	}

	if err := ws.Destroy(ctx, restoredA); err != nil {
		t.Fatalf("destroy A: %v", err)
	}
	if err := ws.Destroy(ctx, restoredB); err != nil {
		t.Fatalf("destroy B: %v", err)
	}
}

// TestWorkspaceIntegrationRestoreLockedMissingWorktreeIsTypedError is the
// real-git regression test for the locked-worktree finding on
// pruneIfWorktreeDirMissing (PR #3098 review, illegalcall): `git worktree
// prune` deliberately leaves a locked registration in place even when its
// directory is gone, and both `git worktree add` and
// `git worktree remove --force` at that path then fail with an opaque
// "missing but locked worktree" git error. pruneIfWorktreeDirMissing must
// detect the lock itself from the registration and fail with the typed
// ports.ErrWorkspaceLocked before ever calling git to add or remove, rather
// than relaying that opaque failure downstream.
func TestWorkspaceIntegrationRestoreLockedMissingWorktreeIsTypedError(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-locked", Branch: "child-locked"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, repo, "worktree", "lock", info.Path)
	if err := os.RemoveAll(info.Path); err != nil {
		t.Fatalf("remove dir: %v", err)
	}

	// Wrap the real runner (still executes real git for every call) to catch
	// whether Restore ever attempts `worktree add` at the locked path: it must
	// not, since attempting it is exactly the opaque failure this fix avoids.
	var attemptedAdd bool
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if strings.Contains(joined, "worktree add") && strings.Contains(joined, info.Path) {
			attemptedAdd = true
		}
		return runCommand(ctx, binary, args...)
	}

	_, restoreErr := ws.Restore(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-locked", Branch: "child-locked", Path: info.Path})
	if !errors.Is(restoreErr, ports.ErrWorkspaceLocked) {
		t.Fatalf("restore locked-missing error = %v, want ports.ErrWorkspaceLocked", restoreErr)
	}
	if attemptedAdd {
		t.Fatal("Restore attempted `git worktree add` at a locked, missing worktree path")
	}

	// Clean up: unlock so TempDir teardown (and, defensively, any leftover
	// registration) does not leave a locked path behind.
	runGit(t, git, repo, "worktree", "unlock", info.Path)
}

// TestWorkspaceIntegrationRestoreDoesNotDestroyWorktreeRecreatedMidRecovery is
// the real-git regression test for the concurrent-restore finding on stale
// registration recovery (PR #3098 review, illegalcall). The "this registration's
// directory is missing" observation and the recovery that acts on it cannot be
// one atomic step, and RestoreWithMode has no per-session restore guard, so a
// second restore of the same session can recreate the worktree in between. The
// earlier fix recovered with `git worktree remove --force <path>`, which in that
// window deletes a live worktree and every uncommitted file in it. Recovery now
// goes through `git worktree add --force`, git's own override for a
// missing-but-registered path, which git refuses outright when the directory
// exists and is non-empty: the losing restore fails loudly and the winner's work
// survives.
//
// The interleaving is forced deterministically rather than raced: the hooked
// runner recreates the worktree and writes an uncommitted sentinel file just
// before the first registration-mutating git command Restore issues, which is
// exactly the window the finding describes.
func TestWorkspaceIntegrationRestoreDoesNotDestroyWorktreeRecreatedMidRecovery(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "child"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	// The out-of-band deletion #2775 hit: directory gone, registration intact.
	if err := os.RemoveAll(info.Path); err != nil {
		t.Fatalf("remove dir: %v", err)
	}

	sentinel := filepath.Join(info.Path, "AGENT_WORK.txt")
	raced := false
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		mutatesRegistration := strings.Contains(joined, "worktree add") ||
			strings.Contains(joined, "worktree remove") ||
			strings.Contains(joined, "worktree prune")
		if !raced && mutatesRegistration {
			raced = true
			// Stand in for the concurrent restore that wins the race: it
			// recreates the worktree at the same path, and its agent
			// immediately has uncommitted work there.
			runGit(t, git, repo, "worktree", "add", "--force", info.Path, "child")
			if err := os.WriteFile(sentinel, []byte("uncommitted agent work\n"), 0o644); err != nil {
				t.Fatalf("write sentinel: %v", err)
			}
		}
		return runCommand(ctx, binary, args...)
	}

	restored, restoreErr := ws.Restore(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "child", Path: info.Path})
	if !raced {
		t.Fatal("Restore issued no registration-mutating git command, so the race window was never forced")
	}
	if _, err := os.Stat(sentinel); err != nil {
		t.Fatalf("uncommitted work in the concurrently recreated worktree did not survive stale-registration recovery: %v", err)
	}
	// Losing the race must not be reported as success for a worktree this
	// restore did not materialize.
	if restoreErr == nil && restored.Path != info.Path {
		t.Fatalf("restored = %#v, want a handle to the live worktree at %q", restored, info.Path)
	}
}

// TestWorkspaceIntegrationAddNewBranchRecoversStaleRegistration is the real-git
// regression test for the branch-already-created finding (PR #3098 review,
// illegalcall): `git worktree add -b <branch> <path> <base>` creates
// refs/heads/<branch> BEFORE it validates <path>, so an attempt that fails on a
// stale registration still leaves the branch behind. Retrying the same `-b`
// form with --force therefore never recovered, it failed with "a branch named
// ... already exists", leaving the stray ref and no worktree.
//
// The fake runner could not catch this: it modelled the failed `-b` invocation
// as side-effect-free, so the `--force -b` retry "succeeded" there while real
// git refused it. This drives real git instead, at the same entry point both
// callers use (force=false against a path git already has a registration for:
// createWorkspaceProjectRepo's shape before its pre-check existed, and
// addWorktree's shape when the registration goes stale after its pre-check).
//
// Verified to fail on the previous commit with
// `fatal: a branch named 'child-new' already exists`.
func TestWorkspaceIntegrationAddNewBranchRecoversStaleRegistration(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()

	// A registration whose directory is gone: the #2775 shape.
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "child-old"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := os.RemoveAll(info.Path); err != nil {
		t.Fatalf("remove dir: %v", err)
	}

	// force=false is what a caller passes when its own pre-check did not see the
	// registration go stale, so this exercises the recovery, not the pre-check.
	if err := ws.addNewBranchWorktree(ctx, repo, "child-new", info.Path, "origin/main", false); err != nil {
		t.Fatalf("addNewBranchWorktree over a stale registration: %v", err)
	}

	if _, err := os.Stat(filepath.Join(info.Path, "README.md")); err != nil {
		t.Fatalf("recovered worktree was not materialized: %v", err)
	}
	out, err := exec.Command(git, "-C", info.Path, "rev-parse", "--abbrev-ref", "HEAD").Output()
	if err != nil {
		t.Fatalf("rev-parse recovered worktree: %v", err)
	}
	if got := strings.TrimSpace(string(out)); got != "child-new" {
		t.Fatalf("recovered worktree branch = %q, want child-new", got)
	}
	// The branch must sit on the requested base, i.e. the retry produced what
	// the `-b` form would have, not some other ref.
	head, err := exec.Command(git, "-C", repo, "rev-parse", "refs/heads/child-new").Output()
	if err != nil {
		t.Fatalf("rev-parse child-new: %v", err)
	}
	base, err := exec.Command(git, "-C", repo, "rev-parse", "origin/main").Output()
	if err != nil {
		t.Fatalf("rev-parse origin/main: %v", err)
	}
	if strings.TrimSpace(string(head)) != strings.TrimSpace(string(base)) {
		t.Fatalf("child-new = %s, want origin/main %s", head, base)
	}
}

// TestWorkspaceIntegrationAutoRejectsUnmarkedRemotelessRepo proves automatic
// selection never silently treats the active (or conventionally named) local
// branch as the repository default.
func TestWorkspaceIntegrationAutoRejectsUnmarkedRemotelessRepo(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "unmarked")
	run(t, git, "init", "-b", "main", repo)
	runGit(t, git, repo, "config", "core.autocrlf", "false")
	runGit(t, git, repo, "config", "user.email", "ao@example.com")
	runGit(t, git, repo, "config", "user.name", "Ao Agents")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("seed\n"), 0o644); err != nil {
		t.Fatalf("write seed: %v", err)
	}
	runGit(t, git, repo, "add", "README.md")
	runGit(t, git, repo, "commit", "-m", "seed")
	runGit(t, git, repo, "switch", "-c", "feature/temporary")

	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	_, err = ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "ao/proj-1"})
	if !errors.Is(err, ports.ErrWorkspaceDefaultBranchUnresolved) {
		t.Fatalf("Create error = %v, want ErrWorkspaceDefaultBranchUnresolved", err)
	}
	if strings.Contains(err.Error(), "remote set-head") || !strings.Contains(err.Error(), "set the project's default branch") || !strings.Contains(err.Error(), repo) {
		t.Fatalf("Create error = %v, want a repository-specific remedy that works without a remote", err)
	}
	if out, err := exec.Command(git, "-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/ao/proj-1").CombinedOutput(); err == nil {
		t.Fatalf("unresolved auto selection leaked a session branch: %s", out)
	}

	// With a remote that advertises no HEAD, the remote HEAD is the thing to fix.
	runGit(t, git, repo, "remote", "add", "origin", filepath.Join(tmp, "missing.git"))
	_, err = ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess2", Branch: "ao/proj-2"})
	if !errors.Is(err, ports.ErrWorkspaceDefaultBranchUnresolved) || !strings.Contains(err.Error(), "remote set-head") {
		t.Fatalf("Create error = %v, want remote HEAD remediation", err)
	}
}

func TestWorkspaceIntegrationAutoUsesAOInitializedRemotelessDefault(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	run(t, git, "init", "-b", "main", repo)
	runGit(t, git, repo, "config", "core.autocrlf", "false")
	runGit(t, git, repo, "config", "user.email", "ao@example.com")
	runGit(t, git, repo, "config", "user.name", "Ao Agents")
	runGit(t, git, repo, "config", "ao.defaultBranch", "main")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("seed\n"), 0o644); err != nil {
		t.Fatalf("write seed: %v", err)
	}
	runGit(t, git, repo, "add", "README.md")
	runGit(t, git, repo, "commit", "-m", "seed")
	runGit(t, git, repo, "switch", "-c", "feature/temporary")

	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo},
	})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "ao/proj-1"})
	if err != nil {
		t.Fatalf("create in AO-initialized repo: %v", err)
	}
	if got := gitOutput(t, git, info.Path, "merge-base", "HEAD", "refs/heads/main"); got != gitOutput(t, git, repo, "rev-parse", "refs/heads/main") {
		t.Fatalf("worktree base = %s, want AO-recorded main", got)
	}
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy: %v", err)
	}
}

func TestWorkspaceIntegrationAutoUsesRequestedRemoteBranchWithoutRemoteHead(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	branch := "feature/resume"
	sha := gitOutput(t, git, repo, "rev-parse", "HEAD")
	runGit(t, git, repo, "update-ref", "refs/remotes/origin/"+branch, sha)
	runGit(t, git, repo, "update-ref", "refs/remotes/origin/release", sha)
	runGit(t, git, repo, "update-ref", "-d", "refs/remotes/origin/main")
	runGit(t, git, repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
	origin := gitOutput(t, git, repo, "remote", "get-url", "origin")
	runGit(t, git, origin, "update-ref", "--no-deref", "HEAD", sha)

	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo},
	})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{
		ProjectID: "proj", SessionID: "sess", Branch: branch,
	})
	if err != nil {
		t.Fatalf("create from requested remote branch: %v", err)
	}
	if info.BaseRef != "refs/remotes/origin/"+branch {
		t.Fatalf("base ref = %q, want requested origin branch", info.BaseRef)
	}
	if got := gitOutput(t, git, info.Path, "rev-parse", "HEAD"); got != sha {
		t.Fatalf("worktree HEAD = %s, want requested remote SHA %s", got, sha)
	}
}

func TestWorkspaceIntegrationRequestedRemoteBranchKeepsDefaultComparisonBase(t *testing.T) {
	git := requireGit(t)
	for _, tc := range []struct {
		name        string
		baseBranch  string
		wantBaseRef string
	}{
		{name: "automatic default", wantBaseRef: "refs/remotes/origin/main"},
		{name: "explicit default", baseBranch: "main", wantBaseRef: "origin/main"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			branch := "feature/resume"
			defaultSHA, featureSHA := pushRemoteBranchCommit(t, git, repo, "main", branch)

			ws, err := New(Options{
				Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo},
			})
			if err != nil {
				t.Fatalf("new: %v", err)
			}
			info, err := ws.Create(context.Background(), ports.WorkspaceConfig{
				ProjectID: "proj", SessionID: "sess", Branch: branch, BaseBranch: tc.baseBranch,
			})
			if err != nil {
				t.Fatalf("create from requested remote branch: %v", err)
			}
			if info.BaseRef != tc.wantBaseRef {
				t.Fatalf("base ref = %q, want repository default %q", info.BaseRef, tc.wantBaseRef)
			}
			if got := gitOutput(t, git, info.Path, "rev-parse", "HEAD"); got != featureSHA {
				t.Fatalf("worktree HEAD = %s, want requested remote branch %s", got, featureSHA)
			}
			if got := gitOutput(t, git, info.Path, "merge-base", "HEAD", info.BaseRef); got != defaultSHA {
				t.Fatalf("comparison merge-base = %s, want repository default %s", got, defaultSHA)
			}
		})
	}
}

func TestWorkspaceIntegrationRemotelessRootUsesImportedDefaultBranch(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginCloneOnBranch(t, git, filepath.Join(tmp, "root"), "trunk")
	gitOutput(t, git, rootRepo, "remote", "remove", "origin")
	childRepo := setupOriginCloneOnBranch(t, git, filepath.Join(tmp, "child"), "dev")
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "orch", Kind: "orchestrator", Branch: "ao/proj-orch",
		RootRepoPath: rootRepo,
		BaseBranch:   "trunk",
		Repos:        []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo}},
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), cfg)
	if err != nil {
		t.Fatalf("spawn with imported root default: %v", err)
	}
	defer func() {
		if err := ws.DestroyWorkspaceProject(context.Background(), info); err != nil {
			t.Errorf("destroy: %v", err)
		}
	}()
	if len(info.Worktrees) != 2 {
		t.Fatalf("worktrees = %d, want root and child", len(info.Worktrees))
	}
	for _, wt := range info.Worktrees {
		want := gitOutput(t, git, rootRepo, "rev-parse", "trunk")
		if wt.RepoName == "api" {
			want = gitOutput(t, git, childRepo, "rev-parse", "origin/dev")
		}
		if got := gitOutput(t, git, wt.Path, "rev-parse", "HEAD"); got != want {
			t.Errorf("%s HEAD = %s, want %s", wt.RepoName, got, want)
		}
	}
}

func TestWorkspaceIntegrationWorkspaceProjectInfersPerRepoDefaultBranches(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginCloneOnBranch(t, git, filepath.Join(tmp, "root"), "trunk")
	devChildRepo := setupOriginCloneOnBranch(t, git, filepath.Join(tmp, "dev-child"), "dev")
	mainChildRepo := setupOriginClone(t, git, filepath.Join(tmp, "main-child"))
	devDefaultSHA, devSessionSHA := pushRemoteBranchCommit(t, git, devChildRepo, "dev", "ao/proj-1")

	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID:    "proj",
		SessionID:    "sess",
		Kind:         "worker",
		Branch:       "ao/proj-1",
		RootRepoPath: rootRepo,
		Repos: []ports.WorkspaceProjectRepoConfig{
			{
				Name:         "api",
				RelativePath: "services/api",
				RepoPath:     devChildRepo,
			},
			{
				Name:         "web",
				RelativePath: "apps/web",
				RepoPath:     mainChildRepo,
			},
		},
	})
	if err != nil {
		t.Fatalf("create workspace project: %v", err)
	}
	if len(info.Worktrees) != 3 {
		t.Fatalf("worktrees = %d, want root and two children: %#v", len(info.Worktrees), info.Worktrees)
	}
	wantRefs := map[string]string{
		"__root__": "refs/heads/trunk",
		"api":      "refs/remotes/origin/dev",
		"web":      "refs/remotes/origin/main",
	}
	for _, wt := range info.Worktrees {
		if wt.BaseRef != wantRefs[wt.RepoName] {
			t.Fatalf("worktree %q base ref = %q, want %q", wt.RepoName, wt.BaseRef, wantRefs[wt.RepoName])
		}
		if got := gitOutput(t, git, wt.RepoPath, "rev-parse", wt.BaseRef); wt.BaseSHA != got {
			t.Fatalf("worktree %q base SHA = %q, want default SHA %q", wt.RepoName, wt.BaseSHA, got)
		}
	}
	devChildPath := filepath.Join(info.Root.Path, "services", "api")
	if _, err := os.Stat(filepath.Join(devChildPath, "README.md")); err != nil {
		t.Fatalf("dev child worktree missing seed file: %v", err)
	}
	devChildHead := gitOutput(t, git, devChildRepo, "rev-parse", "refs/heads/ao/proj-1")
	devChildBase := gitOutput(t, git, devChildRepo, "rev-parse", "origin/dev")
	if devChildBase != devDefaultSHA {
		t.Fatalf("dev child default = %s, want original default %s", devChildBase, devDefaultSHA)
	}
	if devChildHead != devSessionSHA {
		t.Fatalf("dev child branch seed = %s, want requested remote branch %s", devChildHead, devSessionSHA)
	}
	mainChildHead := gitOutput(t, git, mainChildRepo, "rev-parse", "refs/heads/ao/proj-1")
	mainChildBase := gitOutput(t, git, mainChildRepo, "rev-parse", "origin/main")
	if mainChildHead != mainChildBase {
		t.Fatalf("main child branch base = %s, want origin/main %s", mainChildHead, mainChildBase)
	}
	rootHead := gitOutput(t, git, rootRepo, "rev-parse", "refs/heads/ao/proj-1")
	rootBase := gitOutput(t, git, rootRepo, "rev-parse", "origin/trunk")
	if rootHead != rootBase {
		t.Fatalf("root branch base = %s, want origin/trunk %s", rootHead, rootBase)
	}
	if err := ws.DestroyWorkspaceProject(context.Background(), info); err != nil {
		t.Fatalf("destroy workspace project: %v", err)
	}
}

func TestWorkspaceIntegrationWorkspaceProjectCreateRecoversExistingPreparation(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	ws, err := New(Options{
		Binary: git, ManagedRoot: filepath.Join(tmp, "managed"),
		RepoResolver: StaticRepoResolver{"proj": rootRepo},
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "sess", Kind: "worker", Branch: "ao/prepared",
		RootRepoPath: rootRepo,
		Repos: []ports.WorkspaceProjectRepoConfig{{
			Name: "child", RelativePath: "child", RepoPath: childRepo,
		}},
	}
	first, err := ws.CreateWorkspaceProject(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	child := first.Worktrees[1]
	if err := ws.forceDestroyPath(context.Background(), child.RepoPath, child.Path); err != nil {
		t.Fatalf("simulate interrupted child creation: %v", err)
	}
	second, err := ws.CreateWorkspaceProject(context.Background(), cfg)
	if err != nil {
		t.Fatalf("recover existing preparation: %v", err)
	}
	if second.Root.Path != first.Root.Path || second.Root.Branch != first.Root.Branch {
		t.Fatalf("recovered root = %+v, want %+v", second.Root, first.Root)
	}
	if len(second.Worktrees) != len(first.Worktrees) {
		t.Fatalf("recovered worktrees = %d, want %d", len(second.Worktrees), len(first.Worktrees))
	}
	if _, err := os.Stat(child.Path); err != nil {
		t.Fatalf("missing child was not recreated: %v", err)
	}
	if err := ws.DestroyWorkspaceProject(context.Background(), second); err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceIntegrationDestroyWorkspaceProjectPreservesDirtyChild(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "sess", Kind: "worker", Branch: "ao/dirty-child",
		RootRepoPath: rootRepo,
		Repos:        []ports.WorkspaceProjectRepoConfig{{Name: "child", RelativePath: "child", RepoPath: childRepo}},
	})
	if err != nil {
		t.Fatal(err)
	}
	dirtyFile := filepath.Join(info.Worktrees[1].Path, "user-change.txt")
	if err := os.WriteFile(dirtyFile, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := ws.DestroyWorkspaceProject(context.Background(), info); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy dirty workspace project = %v, want ErrWorkspaceDirty", err)
	}
	if content, err := os.ReadFile(dirtyFile); err != nil || string(content) != "keep me" {
		t.Fatalf("dirty child was lost: %q, %v", content, err)
	}
}

func TestWorkspaceIntegrationWorkspaceProjectChecksOutTrackedFolders(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(rootRepo, "api"))
	asset := filepath.Join(rootRepo, "notes")
	if err := os.MkdirAll(filepath.Join(asset, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	sourceFile := filepath.Join(asset, "nested", "context.txt")
	if err := os.WriteFile(sourceFile, []byte("source context"), 0o640); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, rootRepo, "add", "notes/nested/context.txt")
	runGit(t, git, rootRepo, "commit", "-m", "track workspace notes")
	runGit(t, git, rootRepo, "push", "origin", "main")

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "sess", Kind: "worker", Branch: "ao/assets",
		RootRepoPath: rootRepo,
		Repos:        []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo}},
	})
	if err != nil {
		t.Fatalf("create workspace project: %v", err)
	}
	copied, err := os.ReadFile(filepath.Join(info.Root.Path, "notes", "nested", "context.txt"))
	if err != nil || string(copied) != "source context" {
		t.Fatalf("tracked file = %q, %v", copied, err)
	}
	if len(info.Worktrees) != 2 || info.Worktrees[1].RepoName != "api" {
		t.Fatalf("worktrees = %#v, want root and independent api child", info.Worktrees)
	}
	if _, err := os.Stat(filepath.Join(info.Root.Path, "api", "README.md")); err != nil {
		t.Fatalf("child worktree missing: %v", err)
	}
	if err := ws.DestroyWorkspaceProject(context.Background(), info); err != nil {
		t.Fatalf("destroy clean workspace project: %v", err)
	}
	if _, err := os.Stat(info.Root.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session copy still exists after cleanup: %v", err)
	}
	if got, err := os.ReadFile(sourceFile); err != nil || string(got) != "source context" {
		t.Fatalf("source asset changed during lifecycle: %q, %v", got, err)
	}
}

// A start cancelled after its root worktree exists must still remove that
// root; otherwise a retry finds it and treats the half-built session as ready.
func TestWorkspaceIntegrationWorkspaceProjectCancelledStartRemovesRoot(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "api"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cancelled := false
	ws.run = func(runCtx context.Context, binary string, args ...string) ([]byte, error) {
		out, err := runCommand(runCtx, binary, args...)
		joined := strings.Join(args, " ")
		if err == nil && !cancelled && strings.Contains(joined, "worktree add") {
			cancelled = true
			cancel() // the root worktree now exists; fail every later step
		}
		return out, err
	}

	_, err = ws.CreateWorkspaceProject(ctx, ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "sess", Kind: "worker", Branch: "ao/cancelled",
		RootRepoPath: rootRepo,
		Repos:        []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo}},
	})
	if err == nil || !cancelled {
		t.Fatalf("create after cancellation = %v (cancelled %v), want an error after the root was added", err, cancelled)
	}
	ws.waitForDiscards()
	rootPath := filepath.Join(tmp, "managed", "proj", "worker", "sess")
	if _, statErr := os.Stat(rootPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("root worktree left behind after a cancelled start: %v", statErr)
	}
	if list := gitOutput(t, git, rootRepo, "worktree", "list", "--porcelain"); strings.Contains(list, filepath.Join("managed", "proj", "worker", "sess")) {
		t.Fatalf("root worktree still registered after a cancelled start:\n%s", list)
	}
}

func TestWorkspaceIntegrationWorkspaceProjectRepairsRemotelessRootDefault(t *testing.T) {
	git := requireGit(t)
	for _, kind := range []domain.SessionKind{domain.KindWorker, domain.KindOrchestrator} {
		t.Run(string(kind), func(t *testing.T) {
			tmp := t.TempDir()
			rootRepo := filepath.Join(tmp, "root")
			run(t, git, "init", "-b", "trunk", rootRepo)
			runGit(t, git, rootRepo, "config", "user.email", "ao@example.com")
			runGit(t, git, rootRepo, "config", "user.name", "AO Test")
			if err := os.WriteFile(filepath.Join(rootRepo, "README.md"), []byte("root\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			runGit(t, git, rootRepo, "add", "README.md")
			runGit(t, git, rootRepo, "commit", "-m", "initial")
			childRepo := setupOriginClone(t, git, filepath.Join(rootRepo, "api"))

			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
			if err != nil {
				t.Fatal(err)
			}
			info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
				ProjectID: "proj", SessionID: domain.SessionID("sess-" + string(kind)), Kind: kind, Branch: "ao/local-root-" + string(kind),
				RootRepoPath: rootRepo,
				Repos:        []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo}},
			})
			if err != nil {
				t.Fatalf("create workspace project: %v", err)
			}
			defer func() { _ = ws.DestroyWorkspaceProject(context.Background(), info) }()
			if info.Root.BaseRef != "refs/heads/trunk" {
				t.Fatalf("root BaseRef = %q, want local trunk", info.Root.BaseRef)
			}
			if got := gitOutput(t, git, rootRepo, "config", "--local", "--get", "ao.defaultBranch"); got != "trunk" {
				t.Fatalf("recorded root default = %q, want trunk", got)
			}
			if len(info.Worktrees) != 2 || info.Worktrees[1].RepoName != "api" {
				t.Fatalf("worktrees = %#v, want repaired root and api child", info.Worktrees)
			}
		})
	}
}

func TestFetchDefaultBranchRefreshesRemoteTrackingRef(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	root := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	// Exclude main from remote.origin.fetch. The explicit destination refspec
	// must still update origin/main instead of succeeding with only FETCH_HEAD.
	runGit(t, git, repo, "config", "remote.origin.fetch", "+refs/heads/restricted-only:refs/remotes/origin/restricted-only")
	originURL := gitOutput(t, git, repo, "remote", "get-url", "origin")
	updater := filepath.Join(tmp, "updater")
	run(t, git, "clone", originURL, updater)
	runGit(t, git, updater, "config", "user.email", "ao@example.com")
	runGit(t, git, updater, "config", "user.name", "Ao Agents")
	runGit(t, git, updater, "checkout", "-B", "main", "origin/main")
	if err := os.WriteFile(filepath.Join(updater, "fresh.txt"), []byte("fresh\n"), 0o644); err != nil {
		t.Fatalf("write fresh file: %v", err)
	}
	runGit(t, git, updater, "add", "fresh.txt")
	runGit(t, git, updater, "commit", "-m", "fresh")
	freshMain := gitOutput(t, git, updater, "rev-parse", "HEAD")
	runGit(t, git, updater, "push", "origin", "HEAD:main")

	staleOriginMain := gitOutput(t, git, repo, "rev-parse", "refs/remotes/origin/main")
	if staleOriginMain == freshMain {
		t.Fatal("test setup did not leave local origin/main stale")
	}
	target, err := ws.ResolveDefaultBranch(context.Background(), repo, "main")
	if err != nil {
		t.Fatalf("resolve default branch: %v", err)
	}
	if target.BaseRef != "refs/remotes/origin/main" {
		t.Fatalf("base ref = %q, want refs/remotes/origin/main", target.BaseRef)
	}
	if err := ws.FetchDefaultBranch(context.Background(), repo, target); err != nil {
		t.Fatalf("fetch default branch: %v", err)
	}
	if got := gitOutput(t, git, repo, "rev-parse", "refs/remotes/origin/main"); got != freshMain {
		t.Fatalf("origin/main = %s, want refreshed %s", got, freshMain)
	}
}

func TestResolveDefaultBranchKeepsSlashBranchOnOriginWithoutMatchingRemote(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}

	target, err := ws.ResolveDefaultBranch(context.Background(), repo, "release/2026")
	if err != nil {
		t.Fatalf("resolve slash branch: %v", err)
	}
	want := ports.WorkspaceDefaultBranch{Remote: "origin", Branch: "release/2026", BaseRef: "refs/remotes/origin/release/2026"}
	if target != want {
		t.Fatalf("target = %#v, want %#v", target, want)
	}
}

func TestResolveDefaultBranchFallsBackToLocalHeadWhenExplicitBranchHasNoRemoteTrackingRef(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	run(t, git, "init", "-b", "main", repo)
	runGit(t, git, repo, "config", "user.email", "ao@example.com")
	runGit(t, git, repo, "config", "user.name", "Ao Agents")
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("seed\n"), 0o644); err != nil {
		t.Fatalf("write seed: %v", err)
	}
	runGit(t, git, repo, "add", "README.md")
	runGit(t, git, repo, "commit", "-m", "seed")
	runGit(t, git, repo, "remote", "add", "origin", "https://github.com/example/missing.git")

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}

	target, err := ws.ResolveDefaultBranch(context.Background(), repo, "main")
	if err != nil {
		t.Fatalf("resolve default branch: %v", err)
	}
	want := ports.WorkspaceDefaultBranch{Remote: "origin", Branch: "main", BaseRef: "refs/heads/main"}
	if target != want {
		t.Fatalf("target = %#v, want %#v", target, want)
	}
	if err := ws.FetchDefaultBranch(context.Background(), repo, target); err != nil {
		t.Fatalf("fetch default branch local fallback: %v", err)
	}
}

func TestWorkspaceIntegrationRefreshesInferredChildBaseBeforeMaterialization(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	rootRepo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	childRepo := setupOriginCloneOnBranch(t, git, filepath.Join(tmp, "child"), "dev")
	originURL := gitOutput(t, git, childRepo, "remote", "get-url", "origin")
	updater := filepath.Join(tmp, "child-updater")
	run(t, git, "clone", originURL, updater)
	runGit(t, git, updater, "config", "user.email", "ao@example.com")
	runGit(t, git, updater, "config", "user.name", "Ao Agents")
	runGit(t, git, updater, "checkout", "-B", "dev", "origin/dev")
	if err := os.WriteFile(filepath.Join(updater, "fresh-child.txt"), []byte("fresh\n"), 0o644); err != nil {
		t.Fatalf("write fresh child file: %v", err)
	}
	runGit(t, git, updater, "add", "fresh-child.txt")
	runGit(t, git, updater, "commit", "-m", "advance child dev")
	freshChild := gitOutput(t, git, updater, "rev-parse", "HEAD")
	runGit(t, git, updater, "push", "origin", "HEAD:dev")

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": rootRepo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	// Resolving the clone's cached default looks the remote HEAD up again in
	// the background; let it finish before the temporary repositories go.
	t.Cleanup(ws.waitForHeadRefreshes)
	childTarget, err := ws.ResolveDefaultBranch(context.Background(), childRepo, "")
	if err != nil {
		t.Fatalf("resolve inferred child default: %v", err)
	}
	if got, want := childTarget.BaseRef, "refs/remotes/origin/dev"; got != want {
		t.Fatalf("inferred child base ref = %q, want %q", got, want)
	}
	if err := ws.FetchDefaultBranch(context.Background(), childRepo, childTarget); err != nil {
		t.Fatalf("refresh inferred child default: %v", err)
	}

	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID:    "proj",
		SessionID:    "sess-fresh-child",
		Kind:         "worker",
		Branch:       "ao/proj-fresh-child",
		RootRepoPath: rootRepo,
		BaseBranch:   "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{
			Name:         "api",
			RelativePath: "services/api",
			RepoPath:     childRepo,
			BaseRef:      childTarget.BaseRef,
		}},
	})
	if err != nil {
		t.Fatalf("create workspace project: %v", err)
	}
	childWorktree := info.Worktrees[1]
	if got := gitOutput(t, git, childWorktree.Path, "rev-parse", "HEAD"); got != freshChild {
		t.Fatalf("child worktree HEAD = %s, want refreshed %s", got, freshChild)
	}
	if childWorktree.BaseSHA != freshChild {
		t.Fatalf("child BaseSHA = %s, want refreshed %s", childWorktree.BaseSHA, freshChild)
	}
}

func TestWorkspaceIntegrationCanonicalBaseRefAvoidsRemoteNameCollision(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "repo"))
	originURL := gitOutput(t, git, repo, "remote", "get-url", "origin")

	collisionUpdater := filepath.Join(tmp, "collision-updater")
	run(t, git, "clone", originURL, collisionUpdater)
	runGit(t, git, collisionUpdater, "config", "user.email", "ao@example.com")
	runGit(t, git, collisionUpdater, "config", "user.name", "Ao Agents")
	runGit(t, git, collisionUpdater, "checkout", "-b", "upstream/main", "origin/main")
	if err := os.WriteFile(filepath.Join(collisionUpdater, "collision.txt"), []byte("origin collision\n"), 0o644); err != nil {
		t.Fatalf("write collision file: %v", err)
	}
	runGit(t, git, collisionUpdater, "add", "collision.txt")
	runGit(t, git, collisionUpdater, "commit", "-m", "origin collision branch")
	collisionSHA := gitOutput(t, git, collisionUpdater, "rev-parse", "HEAD")
	runGit(t, git, collisionUpdater, "push", "origin", "HEAD:refs/heads/upstream/main")
	runGit(t, git, repo, "fetch", "origin", "+refs/heads/upstream/main:refs/remotes/origin/upstream/main")

	upstreamBare := filepath.Join(tmp, "upstream.git")
	run(t, git, "init", "--bare", upstreamBare)
	upstreamUpdater := filepath.Join(tmp, "upstream-updater")
	run(t, git, "clone", originURL, upstreamUpdater)
	runGit(t, git, upstreamUpdater, "config", "user.email", "ao@example.com")
	runGit(t, git, upstreamUpdater, "config", "user.name", "Ao Agents")
	runGit(t, git, upstreamUpdater, "checkout", "-B", "main", "origin/main")
	if err := os.WriteFile(filepath.Join(upstreamUpdater, "upstream.txt"), []byte("configured upstream\n"), 0o644); err != nil {
		t.Fatalf("write upstream file: %v", err)
	}
	runGit(t, git, upstreamUpdater, "add", "upstream.txt")
	runGit(t, git, upstreamUpdater, "commit", "-m", "configured upstream main")
	upstreamSHA := gitOutput(t, git, upstreamUpdater, "rev-parse", "HEAD")
	runGit(t, git, upstreamUpdater, "remote", "add", "upstream-target", upstreamBare)
	runGit(t, git, upstreamUpdater, "push", "upstream-target", "HEAD:main")
	runGit(t, git, repo, "remote", "add", "upstream", upstreamBare)

	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	target, err := ws.ResolveDefaultBranch(context.Background(), repo, "upstream/main")
	if err != nil {
		t.Fatalf("resolve qualified default: %v", err)
	}
	if got, want := target.BaseRef, "refs/remotes/upstream/main"; got != want {
		t.Fatalf("qualified base ref = %q, want %q", got, want)
	}
	if err := ws.FetchDefaultBranch(context.Background(), repo, target); err != nil {
		t.Fatalf("fetch qualified default: %v", err)
	}
	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{
		ProjectID:  "proj",
		SessionID:  "sess-upstream",
		Branch:     "ao/proj-upstream",
		BaseBranch: "upstream/main",
		BaseRef:    target.BaseRef,
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if got := gitOutput(t, git, info.Path, "rev-parse", "HEAD"); got != upstreamSHA {
		t.Fatalf("worktree HEAD = %s, want configured upstream %s (origin collision was %s)", got, upstreamSHA, collisionSHA)
	}
}

func requireGit(t *testing.T) string {
	t.Helper()
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not found")
	}
	return git
}

func setupOriginClone(t *testing.T, git, tmp string) string {
	t.Helper()
	origin := filepath.Join(tmp, "origin.git")
	seed := filepath.Join(tmp, "seed")
	repo := filepath.Join(tmp, "repo")
	run(t, git, "init", "--bare", origin)
	run(t, git, "init", seed)
	runGit(t, git, seed, "config", "core.autocrlf", "false")
	runGit(t, git, seed, "config", "user.email", "ao@example.com")
	runGit(t, git, seed, "config", "user.name", "Ao Agents")
	if err := os.WriteFile(filepath.Join(seed, "README.md"), []byte("seed\n"), 0o644); err != nil {
		t.Fatalf("write seed: %v", err)
	}
	runGit(t, git, seed, "add", "README.md")
	runGit(t, git, seed, "commit", "-m", "seed")
	runGit(t, git, seed, "branch", "-M", "main")
	runGit(t, git, seed, "remote", "add", "origin", origin)
	runGit(t, git, seed, "push", "-u", "origin", "main")
	runGit(t, git, origin, "symbolic-ref", "HEAD", "refs/heads/main")
	run(t, git, "clone", origin, repo)
	runGit(t, git, repo, "config", "core.autocrlf", "false")
	// A clone does not copy the seed's local identity, and CI runners have no
	// global git identity to fall back on, so commit/commit-tree in this repo's
	// worktrees would fail with "empty ident name". Set it on the clone; worktrees
	// inherit the common dir config.
	runGit(t, git, repo, "config", "user.email", "ao@example.com")
	runGit(t, git, repo, "config", "user.name", "Ao Agents")
	runGit(t, git, repo, "checkout", "main")
	runGit(t, git, repo, "reset", "--hard", "HEAD")
	return repo
}

func setupOriginCloneWithSubmodule(t *testing.T, git, tmp string) (repo, oldTip, newTip string) {
	t.Helper()
	return setupOriginCloneWithSubmoduleNested(t, git, tmp, false)
}

func setupOriginCloneWithNestedSubmodule(t *testing.T, git, tmp string) (repo, oldTip, newTip string) {
	t.Helper()
	return setupOriginCloneWithSubmoduleNested(t, git, tmp, true)
}

func setupOriginCloneWithSubmoduleNested(t *testing.T, git, tmp string, nested bool) (repo, oldTip, newTip string) {
	t.Helper()
	repo = setupOriginClone(t, git, tmp)
	sub := filepath.Join(tmp, "sub")
	run(t, git, "init", sub)
	runGit(t, git, sub, "config", "user.email", "ao@example.com")
	runGit(t, git, sub, "config", "user.name", "Ao Agents")
	if err := os.WriteFile(filepath.Join(sub, "SUB.md"), []byte("sub seed\n"), 0o644); err != nil {
		t.Fatalf("write sub seed: %v", err)
	}
	runGit(t, git, sub, "add", "SUB.md")
	runGit(t, git, sub, "commit", "-m", "sub seed")
	if nested {
		nestedRepo := filepath.Join(tmp, "nested")
		run(t, git, "init", nestedRepo)
		runGit(t, git, nestedRepo, "config", "user.email", "ao@example.com")
		runGit(t, git, nestedRepo, "config", "user.name", "Ao Agents")
		if err := os.WriteFile(filepath.Join(nestedRepo, "NESTED.md"), []byte("nested seed\n"), 0o644); err != nil {
			t.Fatalf("write nested seed: %v", err)
		}
		runGit(t, git, nestedRepo, "add", "NESTED.md")
		runGit(t, git, nestedRepo, "commit", "-m", "nested seed")
		runGit(t, git, sub, "-c", "protocol.file.allow=always", "submodule", "add", nestedRepo, "nested")
		runGit(t, git, sub, "add", ".")
		runGit(t, git, sub, "commit", "-m", "add nested submodule")
	}
	oldTip = gitOutput(t, git, sub, "rev-parse", "HEAD")
	if err := os.WriteFile(filepath.Join(sub, "SECOND.md"), []byte("second\n"), 0o644); err != nil {
		t.Fatalf("write sub second: %v", err)
	}
	runGit(t, git, sub, "add", "SECOND.md")
	runGit(t, git, sub, "commit", "-m", "sub second")
	newTip = gitOutput(t, git, sub, "rev-parse", "HEAD")
	// Commit the submodule on main so session branches (created from
	// origin/main) check it out, then publish it for worktrees to resolve.
	runGit(t, git, repo, "-c", "protocol.file.allow=always", "submodule", "add", sub, "sm")
	runGit(t, git, repo, "add", ".")
	runGit(t, git, repo, "commit", "-m", "add submodule")
	runGit(t, git, repo, "push", "origin", "main")
	runGit(t, git, repo, "fetch", "origin")
	return repo, oldTip, newTip
}

func setupOriginCloneOnBranch(t *testing.T, git, tmp, branch string) string {
	t.Helper()
	repo := setupOriginClone(t, git, tmp)
	runGit(t, git, repo, "branch", "-m", "main", branch)
	runGit(t, git, repo, "push", "-u", "origin", branch)
	origin := gitOutput(t, git, repo, "remote", "get-url", "origin")
	runGit(t, git, origin, "symbolic-ref", "HEAD", "refs/heads/"+branch)
	runGit(t, git, repo, "remote", "set-head", "origin", branch)
	return repo
}

func pushRemoteBranchCommit(t *testing.T, git, repo, defaultBranch, branch string) (defaultSHA, branchSHA string) {
	t.Helper()
	defaultSHA = gitOutput(t, git, repo, "rev-parse", "refs/heads/"+defaultBranch)
	runGit(t, git, repo, "switch", "-c", branch)
	if err := os.WriteFile(filepath.Join(repo, "SESSION.md"), []byte("remote session work\n"), 0o644); err != nil {
		t.Fatalf("write session file: %v", err)
	}
	runGit(t, git, repo, "add", "SESSION.md")
	runGit(t, git, repo, "commit", "-m", "session work")
	runGit(t, git, repo, "push", "-u", "origin", branch)
	branchSHA = gitOutput(t, git, repo, "rev-parse", "HEAD")
	runGit(t, git, repo, "switch", defaultBranch)
	runGit(t, git, repo, "branch", "-D", branch)
	return defaultSHA, branchSHA
}

func gitOutput(t *testing.T, git, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command(git, append([]string{"-C", dir}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s -C %s %s: %v\n%s", git, dir, strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func runGit(t *testing.T, git, dir string, args ...string) {
	t.Helper()
	run(t, git, append([]string{"-C", dir}, args...)...)
}

func outputGit(t *testing.T, git, dir string, args ...string) []byte {
	t.Helper()
	out, err := exec.Command(git, append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("%s -C %s %s: %v\n%s", git, dir, strings.Join(args, " "), err, out)
	}
	return out
}

func run(t *testing.T, binary string, args ...string) {
	t.Helper()
	cmd := exec.Command(binary, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s %s: %v\n%s", binary, strings.Join(args, " "), err, out)
	}
}

// BaseRef is the comparison base every spawn carries; only an import's
// StartRef may move where a fresh branch or workspace root begins.
func TestWorkspaceIntegrationOnlyStartRefMovesTheSeed(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "repo"))
	childRepo := setupOriginClone(t, git, filepath.Join(tmp, "child"))
	defaultSHA := gitOutput(t, git, repo, "rev-parse", "origin/main")
	runGit(t, git, repo, "checkout", "-b", "side")
	if err := os.WriteFile(filepath.Join(repo, "side.txt"), []byte("side\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, repo, "add", "side.txt")
	runGit(t, git, repo, "commit", "-m", "side commit")
	sideSHA := gitOutput(t, git, repo, "rev-parse", "HEAD")
	runGit(t, git, repo, "checkout", "main")
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	single := func(session, branch, startRef string) string {
		info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: domain.SessionID(session), Branch: branch, FreshBranch: true, BaseRef: sideSHA, StartRef: startRef})
		if err != nil {
			t.Fatal(err)
		}
		return gitOutput(t, git, info.Path, "rev-parse", "HEAD")
	}
	if got := single("ordinary", "ao/ordinary", ""); got != defaultSHA {
		t.Fatalf("ordinary fresh branch starts at %s, want the default %s", got, defaultSHA)
	}
	if got := single("imported", "ao/imported", sideSHA); got != sideSHA {
		t.Fatalf("imported branch starts at %s, want %s", got, sideSHA)
	}
	project := func(session, startRef string) string {
		info, err := ws.CreateWorkspaceProject(ctx, ports.WorkspaceProjectConfig{
			ProjectID: "proj", SessionID: domain.SessionID(session), Kind: domain.KindWorker, Branch: "ao/" + session,
			RootRepoPath: repo, BaseRef: sideSHA, StartRef: startRef,
			Repos: []ports.WorkspaceProjectRepoConfig{{Name: "api", RelativePath: "api", RepoPath: childRepo}},
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ws.DestroyWorkspaceProject(ctx, info) })
		return gitOutput(t, git, info.Worktrees[0].Path, "rev-parse", "HEAD")
	}
	if got := project("ordinary-root", ""); got != defaultSHA {
		t.Fatalf("ordinary workspace root starts at %s, want the default %s", got, defaultSHA)
	}
	if got := project("imported-root", sideSHA); got != sideSHA {
		t.Fatalf("imported workspace root starts at %s, want %s", got, sideSHA)
	}
}

// git locks a worktree "initializing" while `git worktree add` checks it out.
// One left behind by an add that died is lifted, and the worktree is removed
// the ordinary, non-forced way.
func TestWorkspaceIntegrationDestroyLiftsStaleAddLock(t *testing.T) {
	testDestroyLiftsStaleAddLock(t)
}

// A translated git (German here, when its catalog is installed) words the
// locked-remove error differently; the lift must not depend on that text.
func TestWorkspaceIntegrationDestroyLiftsStaleAddLockUnderTranslatedLocale(t *testing.T) {
	t.Setenv("LC_ALL", "de_DE.UTF-8")
	t.Setenv("LANG", "de_DE.UTF-8")
	t.Setenv("LANGUAGE", "de")
	testDestroyLiftsStaleAddLock(t)
}

func testDestroyLiftsStaleAddLock(t *testing.T) {
	t.Helper()
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-stale", Branch: "child-stale"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	runGit(t, git, repo, "worktree", "lock", "--reason", "initializing", info.Path)

	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy: %v", err)
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worktree still on disk: %v", err)
	}
}

// Lifting a stale add lock never bypasses the dirty-work refusal.
func TestWorkspaceIntegrationDestroyStaleAddLockStillPreservesDirtyWork(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess-dirty", Branch: "child-dirty"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := os.WriteFile(filepath.Join(info.Path, "agent-work.txt"), []byte("unsaved\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, repo, "worktree", "lock", "--reason", "initializing", info.Path)

	if err := ws.Destroy(ctx, info); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy = %v, want ports.ErrWorkspaceDirty", err)
	}
	if _, err := os.Stat(filepath.Join(info.Path, "agent-work.txt")); err != nil {
		t.Fatalf("dirty work lost: %v", err)
	}
}

// A project folder may be named anything the user picked, such as one ending
// in spaces or holding commas and brackets; a session worktree must still be
// created, restored and removed from it.
func TestWorkspaceIntegrationCreateFromOddlyNamedProjectFolder(t *testing.T) {
	git := requireGit(t)
	for _, name := range []string{"test   ", "notes, ideas (v2)", "  café 🚀"} {
		t.Run(name, func(t *testing.T) {
			tmp := t.TempDir()
			repo := filepath.Join(tmp, name)
			if err := os.Rename(setupOriginClone(t, git, tmp), repo); err != nil {
				t.Fatalf("rename repo: %v", err)
			}
			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatalf("new: %v", err)
			}
			ctx := context.Background()
			cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/one"}
			info, err := ws.Create(ctx, cfg)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			if _, err := os.Stat(filepath.Join(info.Path, "README.md")); err != nil {
				t.Fatalf("created worktree missing seed file: %v", err)
			}
			if _, err := ws.Restore(ctx, cfg); err != nil {
				t.Fatalf("restore: %v", err)
			}
			if err := ws.Destroy(ctx, info); err != nil {
				t.Fatalf("destroy: %v", err)
			}
		})
	}
}

func TestWorkspaceIntegrationCreateFetchesStaleBaseBranchBeforeWorktreeCreation(t *testing.T) {
	git := requireGit(t)
	ctx := context.Background()

	advanceRemote := func(t *testing.T, originURL, tmpName, branch, filename, content string) string {
		t.Helper()
		updater := filepath.Join(t.TempDir(), tmpName)
		run(t, git, "clone", originURL, updater)
		runGit(t, git, updater, "config", "user.email", "ao@example.com")
		runGit(t, git, updater, "config", "user.name", "Ao Agents")
		runGit(t, git, updater, "checkout", "-B", branch, "origin/"+branch)
		if err := os.WriteFile(filepath.Join(updater, filename), []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", filename, err)
		}
		runGit(t, git, updater, "add", filename)
		runGit(t, git, updater, "commit", "-m", "advance "+branch+" "+filename)
		sha := gitOutput(t, git, updater, "rev-parse", "HEAD")
		runGit(t, git, updater, "push", "origin", "HEAD:"+branch)
		return sha
	}

	t.Run("explicit base branch fetches stale origin/main", func(t *testing.T) {
		for _, tc := range []struct {
			name  string
			fresh bool
		}{
			{name: "fresh=false", fresh: false},
			{name: "fresh=true", fresh: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tmp := t.TempDir()
				repo := setupOriginClone(t, git, tmp)
				staleC1 := gitOutput(t, git, repo, "rev-parse", "refs/remotes/origin/main")
				originURL := gitOutput(t, git, repo, "remote", "get-url", "origin")

				latestC2 := advanceRemote(t, originURL, "updater", "main", "c2.txt", "c2\n")
				if staleC1 == latestC2 {
					t.Fatal("test setup did not advance remote beyond stale local tracking ref")
				}

				ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
				if err != nil {
					t.Fatalf("new: %v", err)
				}
				info, err := ws.Create(ctx, ports.WorkspaceConfig{
					ProjectID:   "proj",
					SessionID:   "sess-explicit",
					Branch:      "ao/proj-explicit",
					FreshBranch: tc.fresh,
					BaseBranch:  "main",
				})
				if err != nil {
					t.Fatalf("create: %v", err)
				}
				if got := gitOutput(t, git, info.Path, "rev-parse", "HEAD"); got != latestC2 {
					t.Fatalf("worktree HEAD = %s, want latest remote %s (stale was %s)", got, latestC2, staleC1)
				}
			})
		}
	})

	t.Run("explicit remote-qualified base branch fetches stale upstream/main", func(t *testing.T) {
		tmp := t.TempDir()
		repo := setupOriginClone(t, git, tmp)
		originURL := gitOutput(t, git, repo, "remote", "get-url", "origin")

		upstreamBare := filepath.Join(tmp, "upstream.git")
		run(t, git, "init", "--bare", upstreamBare)
		seed := filepath.Join(tmp, "upstream-seed")
		run(t, git, "clone", originURL, seed)
		runGit(t, git, seed, "config", "user.email", "ao@example.com")
		runGit(t, git, seed, "config", "user.name", "Ao Agents")
		runGit(t, git, seed, "remote", "add", "upstream", upstreamBare)
		runGit(t, git, seed, "push", "upstream", "HEAD:main")
		runGit(t, git, repo, "remote", "add", "upstream", upstreamBare)
		runGit(t, git, repo, "fetch", "upstream", "+refs/heads/main:refs/remotes/upstream/main")
		staleC1 := gitOutput(t, git, repo, "rev-parse", "refs/remotes/upstream/main")

		latestC2 := advanceRemote(t, upstreamBare, "upstream-updater", "main", "u2.txt", "u2\n")
		if staleC1 == latestC2 {
			t.Fatal("test setup did not advance upstream beyond stale local tracking ref")
		}

		ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
		if err != nil {
			t.Fatalf("new: %v", err)
		}
		info, err := ws.Create(ctx, ports.WorkspaceConfig{
			ProjectID:  "proj",
			SessionID:  "sess-upstream",
			Branch:     "ao/proj-upstream",
			BaseBranch: "upstream/main",
		})
		if err != nil {
			t.Fatalf("create: %v", err)
		}
		if got := gitOutput(t, git, info.Path, "rev-parse", "HEAD"); got != latestC2 {
			t.Fatalf("worktree HEAD = %s, want latest upstream %s (stale was %s)", got, latestC2, staleC1)
		}
	})

	t.Run("explicit slash base branch without matching remote prefers origin", func(t *testing.T) {
		tmp := t.TempDir()
		repo := setupOriginClone(t, git, tmp)
		originURL := gitOutput(t, git, repo, "remote", "get-url", "origin")

		seed := filepath.Join(t.TempDir(), "release-seed")
		run(t, git, "clone", originURL, seed)
		runGit(t, git, seed, "config", "user.email", "ao@example.com")
		runGit(t, git, seed, "config", "user.name", "Ao Agents")
		runGit(t, git, seed, "checkout", "-b", "release/main", "origin/main")
		if err := os.WriteFile(filepath.Join(seed, "r1.txt"), []byte("r1\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		runGit(t, git, seed, "add", "r1.txt")
		runGit(t, git, seed, "commit", "-m", "r1")
		staleC1 := gitOutput(t, git, seed, "rev-parse", "HEAD")
		runGit(t, git, seed, "push", "origin", "HEAD:refs/heads/release/main")
		runGit(t, git, repo, "fetch", "origin", "+refs/heads/release/main:refs/remotes/origin/release/main")
		runGit(t, git, repo, "branch", "release/main", staleC1)

		latestC2 := advanceRemote(t, originURL, "release-updater", "release/main", "r2.txt", "r2\n")
		if staleC1 == latestC2 {
			t.Fatal("test setup did not advance release/main beyond stale local ref")
		}

		ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
		if err != nil {
			t.Fatalf("new: %v", err)
		}
		info, err := ws.Create(ctx, ports.WorkspaceConfig{
			ProjectID:  "proj",
			SessionID:  "sess-slash",
			Branch:     "ao/proj-slash",
			BaseBranch: "release/main",
		})
		if err != nil {
			t.Fatalf("create: %v", err)
		}
		if got := gitOutput(t, git, info.Path, "rev-parse", "HEAD"); got != latestC2 {
			t.Fatalf("worktree HEAD = %s, want latest origin/release/main %s (stale local was %s)", got, latestC2, staleC1)
		}
	})

	t.Run("automatic default branch fetches on consecutive creates", func(t *testing.T) {
		tmp := t.TempDir()
		repo := setupOriginClone(t, git, tmp)
		staleC1 := gitOutput(t, git, repo, "rev-parse", "refs/remotes/origin/main")
		originURL := gitOutput(t, git, repo, "remote", "get-url", "origin")

		ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
		if err != nil {
			t.Fatalf("new: %v", err)
		}

		latestC2 := advanceRemote(t, originURL, "updater-2", "main", "c2.txt", "c2\n")
		first, err := ws.Create(ctx, ports.WorkspaceConfig{
			ProjectID: "proj",
			SessionID: "sess-auto-1",
			Branch:    "ao/proj-auto-1",
		})
		if err != nil {
			t.Fatalf("first create: %v", err)
		}
		if got := gitOutput(t, git, first.Path, "rev-parse", "HEAD"); got != latestC2 {
			t.Fatalf("first worktree HEAD = %s, want %s (stale was %s)", got, latestC2, staleC1)
		}

		latestC3 := advanceRemote(t, originURL, "updater-3", "main", "c3.txt", "c3\n")
		second, err := ws.Create(ctx, ports.WorkspaceConfig{
			ProjectID: "proj",
			SessionID: "sess-auto-2",
			Branch:    "ao/proj-auto-2",
		})
		if err != nil {
			t.Fatalf("second create: %v", err)
		}
		if got := gitOutput(t, git, second.Path, "rev-parse", "HEAD"); got != latestC3 {
			t.Fatalf("second worktree HEAD = %s, want %s (previous was %s)", got, latestC3, latestC2)
		}
	})
}

// stalledRemote accepts connections and never answers. connected receives each
// connection, and closed reports when the client drops it.
func stalledRemote(t *testing.T) (url string, connected, closed <-chan struct{}) {
	t.Helper()
	t.Setenv("NO_PROXY", "127.0.0.1")
	t.Setenv("no_proxy", "127.0.0.1")
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	opened, dropped := make(chan struct{}, 8), make(chan struct{}, 8)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			t.Cleanup(func() { _ = conn.Close() })
			opened <- struct{}{}
			go func() {
				_, _ = io.Copy(io.Discard, conn)
				dropped <- struct{}{}
			}()
		}
	}()
	return "http://" + listener.Addr().String() + "/repo.git", opened, dropped
}

func TestCancelledFetchKillsGitNetworkHelper(t *testing.T) {
	git := requireGit(t)
	repo := setupOriginClone(t, git, t.TempDir())
	url, connected, closed := stalledRemote(t)
	runGit(t, git, repo, "remote", "set-url", "origin", url)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := runCommand(ctx, git, fetchBranchArgs(repo, "origin", "main")...)
		done <- err
	}()
	select {
	case <-connected:
	case err := <-done:
		t.Fatalf("fetch ended before it reached the remote: %v", err)
	case <-time.After(30 * time.Second):
		t.Fatal("fetch never reached the remote")
	}
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("cancelled fetch succeeded")
		}
	case <-time.After(15 * time.Second):
		t.Fatal("fetch kept waiting for its network helper after it was cancelled")
	}
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("network helper outlived the cancelled fetch")
	}
}

func TestWorkspaceIntegrationAddKilledDuringCheckoutLeavesNoPartialWorktree(t *testing.T) {
	git := requireGit(t)
	for name, fresh := range map[string]bool{"prepared branch": true, "named branch": false} {
		t.Run(name, func(t *testing.T) { testAddKilledDuringCheckout(t, git, fresh) })
	}
}

func testAddKilledDuringCheckout(t *testing.T, git string, fresh bool) {
	t.Helper()
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	names := []string{"a.txt", "b.txt", "c.txt", "d.txt", "e.txt"}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(repo, name), []byte(name+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(repo, ".gitattributes"), []byte("*.txt filter=slow\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, repo, "add", "-A")
	runGit(t, git, repo, "commit", "-m", "files")
	runGit(t, git, repo, "push", "origin", "main")
	started := filepath.Join(tmp, "started")
	runGit(t, git, repo, "config", "filter.slow.smudge", "echo x >'"+filepath.ToSlash(started)+"'; sleep 0.3; cat")
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/slow", BaseBranch: "main", FreshBranch: fresh}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := ws.Create(ctx, cfg)
		done <- err
	}()
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("checkout never started")
		}
	}
	cancel()
	if err := <-done; err == nil {
		t.Fatal("cancelled create succeeded")
	}
	cfg.FreshBranch = false
	info, err := ws.Create(t.Context(), cfg)
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	for _, name := range names {
		if _, err := os.Stat(filepath.Join(info.Path, name)); err != nil {
			t.Errorf("retried worktree is incomplete: %v", err)
		}
	}
	if status := gitOutput(t, git, info.Path, "status", "--porcelain"); status != "" {
		t.Errorf("retried worktree is not clean:\n%s", status)
	}
}

func TestNetworkCommandSucceedsWhileALeftoverProcessHoldsItsOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell script")
	}
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	runGit(t, git, repo, "update-ref", "-d", "refs/remotes/origin/main")
	hold := filepath.Join(tmp, "hold")
	if err := os.WriteFile(hold, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	uploadPack := filepath.Join(tmp, "upload-pack")
	script := "#!/bin/sh\n(while [ -e '" + hold + "' ]; do sleep 0.1; done) </dev/null >/dev/null &\nexec git upload-pack \"$@\"\n"
	if err := os.WriteFile(uploadPack, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, repo, "config", "remote.origin.uploadpack", uploadPack)
	for _, args := range [][]string{remoteBranchExistsArgs(repo, "origin", "main"), fetchBranchArgs(repo, "origin", "main")} {
		type result struct {
			out []byte
			err error
		}
		done := make(chan result, 1)
		go func() {
			out, err := runCommand(t.Context(), git, args...)
			done <- result{out, err}
		}()
		select {
		case got := <-done:
			if got.err != nil {
				t.Fatalf("git %v = %v, want success", args, got.err)
			}
			if gitSubcommand(args) == "ls-remote" && !strings.Contains(string(got.out), "refs/heads/main") {
				t.Fatalf("ls-remote output = %q, want refs/heads/main", got.out)
			}
		case <-time.After(20 * time.Second):
			t.Fatalf("git %v waited for the leftover process", args)
		}
	}
	gitOutput(t, git, repo, "rev-parse", "--verify", "refs/remotes/origin/main")
}

func TestFetchRequestedBranchLookupStaysWithinTheFetchDeadline(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	fetchCtx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	want, _ := fetchCtx.Deadline()
	lookups := 0
	run := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		switch gitSubcommand(args) {
		case "fetch":
			return nil, errors.New("connection reset")
		case "ls-remote":
			lookups++
			if got, ok := ctx.Deadline(); !ok || !got.Equal(want) {
				t.Errorf("lookup deadline = %v, want the fetch's %v", got, want)
			}
			return nil, errors.New("connection reset")
		}
		return run(ctx, binary, args...)
	}
	err = ws.FetchDefaultBranch(fetchCtx, repo, ports.WorkspaceDefaultBranch{
		Remote: "origin", Branch: "feature/remote-only", BaseRef: "refs/remotes/origin/feature/remote-only", Requested: true,
	})
	if !errors.Is(err, ports.ErrWorkspaceBranchNotFetched) || lookups != 1 {
		t.Fatalf("fetch = %v after %d lookups, want an unfetched branch after 1", err, lookups)
	}
}

func TestDefaultBranchRefreshRunsNoChecksAfterItsDeadline(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	run := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if ctx.Err() == nil {
			t.Errorf("git %v ran after the refresh was over", args)
		}
		return run(ctx, binary, args...)
	}
	err = ws.FetchDefaultBranch(ctx, repo, ports.WorkspaceDefaultBranch{
		Remote: "origin", Branch: "not-cached", BaseRef: "refs/remotes/origin/not-cached",
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("refresh = %v, want context.Canceled", err)
	}
}

func TestFetchRequestedBranchFromASlowRemote(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell script")
	}
	git := requireGit(t)
	for name, tc := range map[string]struct {
		branch string
		exists bool
	}{
		"new branch":                   {branch: "feature/new"},
		"branch only the remote knows": {branch: "feature/remote-only", exists: true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			if tc.exists {
				pushRemoteBranchCommit(t, git, repo, "main", tc.branch)
				runGit(t, git, repo, "update-ref", "-d", "refs/remotes/origin/"+tc.branch)
			}
			uploadPack := filepath.Join(tmp, "upload-pack")
			if err := os.WriteFile(uploadPack, []byte("#!/bin/sh\nsleep 4\nexec git upload-pack \"$@\"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			runGit(t, git, repo, "config", "remote.origin.uploadpack", uploadPack)
			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 7*time.Second)
			defer cancel()
			err = ws.FetchDefaultBranch(ctx, repo, ports.WorkspaceDefaultBranch{
				Remote: "origin", Branch: tc.branch, BaseRef: "refs/remotes/origin/" + tc.branch, Requested: true,
			})
			if errors.Is(err, ports.ErrWorkspaceBranchNotFetched) || (err == nil) != tc.exists {
				t.Fatalf("fetch = %v, want success = %v and never an unanswered lookup", err, tc.exists)
			}
		})
	}
}

func TestFetchRequestedBranchWhenTheLocalCheckFails(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	_, fatalErr := runCommand(t.Context(), git, revParseVerifyArgs(filepath.Join(tmp, "missing"), "refs/heads/main")...)
	for name, tc := range map[string]struct {
		probeErr      error
		wantUnfetched bool
	}{
		"check did not finish": {probeErr: context.DeadlineExceeded, wantUnfetched: true},
		"broken repository":    {probeErr: fatalErr},
	} {
		t.Run(name, func(t *testing.T) {
			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatal(err)
			}
			run := ws.run
			ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
				switch gitSubcommand(args) {
				case "fetch", "ls-remote":
					return nil, errors.New("connection reset")
				case "rev-parse":
					return nil, tc.probeErr
				}
				return run(ctx, binary, args...)
			}
			err = ws.FetchDefaultBranch(t.Context(), repo, ports.WorkspaceDefaultBranch{
				Remote: "origin", Branch: "feature/x", BaseRef: "refs/remotes/origin/feature/x", Requested: true,
			})
			if err == nil || errors.Is(err, ports.ErrWorkspaceBranchNotFetched) != tc.wantUnfetched {
				t.Fatalf("fetch = %v, want unfetched = %v", err, tc.wantUnfetched)
			}
		})
	}
}

func TestFetchRequestedBranchReportsOnlyAnUnansweredLookup(t *testing.T) {
	git := requireGit(t)
	for name, tc := range map[string]struct {
		prepare       func(t *testing.T, repo string)
		branch        string
		timeout       time.Duration
		wantUnfetched bool
	}{
		"remote times out": {
			prepare: func(t *testing.T, repo string) {
				url, _, _ := stalledRemote(t)
				runGit(t, git, repo, "remote", "set-url", "origin", url)
			},
			branch: "feature/remote-only", timeout: time.Second, wantUnfetched: true,
		},
		"remote unreachable": {
			prepare: func(t *testing.T, repo string) {
				runGit(t, git, repo, "remote", "set-url", "origin", filepath.Join(repo, "gone.git"))
			},
			branch: "feature/remote-only", wantUnfetched: true,
		},
		"remote unreachable, branch known locally": {
			prepare: func(t *testing.T, repo string) {
				runGit(t, git, repo, "branch", "feature/local")
				runGit(t, git, repo, "remote", "set-url", "origin", filepath.Join(repo, "gone.git"))
			},
			branch: "feature/local",
		},
		"branch missing on the remote": {
			prepare: func(*testing.T, string) {},
			branch:  "feature/new",
		},
		"time runs out before the name check": {
			prepare: func(*testing.T, string) {},
			branch:  "feature/remote-only", timeout: time.Nanosecond, wantUnfetched: true,
		},
		"time runs out before the name check, branch known locally": {
			prepare: func(*testing.T, string) {},
			branch:  "main", timeout: time.Nanosecond,
		},
		"invalid name": {
			prepare: func(*testing.T, string) {},
			branch:  "bad..name",
		},
		"no origin": {
			prepare: func(t *testing.T, repo string) { runGit(t, git, repo, "remote", "remove", "origin") },
			branch:  "feature/new",
		},
	} {
		t.Run(name, func(t *testing.T) {
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			tc.prepare(t, repo)
			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatal(err)
			}
			fetchCtx := t.Context()
			if tc.timeout > 0 {
				var cancel context.CancelFunc
				fetchCtx, cancel = context.WithTimeout(fetchCtx, tc.timeout)
				defer cancel()
			}
			err = ws.FetchDefaultBranch(fetchCtx, repo, ports.WorkspaceDefaultBranch{
				Remote: "origin", Branch: tc.branch, BaseRef: "refs/remotes/origin/" + tc.branch, Requested: true,
			})
			if err == nil {
				t.Fatal("fetch succeeded, want an error")
			}
			if got := errors.Is(err, ports.ErrWorkspaceBranchNotFetched); got != tc.wantUnfetched {
				t.Fatalf("fetch = %v, unfetched = %v, want %v", err, got, tc.wantUnfetched)
			}
		})
	}
}

// A hook that outlives git holds its output pipe, so waiting for the pipe would
// keep an automation's launch slot until the hook ended by itself.
func TestWorkspaceIntegrationAddReturnsWhileHookHangs(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	started := filepath.Join(tmp, "started")
	hook := "#!/bin/sh\n: >\"$(git rev-parse --git-path index.lock)\"\necho x >'" + filepath.ToSlash(started) + "'\nwhile [ -e '" + filepath.ToSlash(started) + "' ]; do sleep 0.1; done\n"
	if err := os.WriteFile(filepath.Join(repo, ".git", "hooks", "post-checkout"), []byte(hook), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Remove(started)
		time.Sleep(500 * time.Millisecond)
	})
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/hook", BaseBranch: "main"}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := ws.Create(ctx, cfg)
		done <- err
	}()
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("hook never started")
		}
	}
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("cancelled create succeeded")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("create still waits for the hook after its context ended")
	}
	retryCtx, cancelRetry := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancelRetry()
	info, err := ws.Create(retryCtx, cfg)
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	if status := gitOutput(t, git, info.Path, "status", "--porcelain"); status != "" {
		t.Errorf("retried worktree is not complete:\n%s", status)
	}
}

// A process a finished hook left behind must neither hold up a start that
// succeeded nor be killed by it.
func TestWorkspaceIntegrationAddIgnoresAProcessItsHookLeftBehind(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	release, survived := filepath.Join(tmp, "release"), filepath.Join(tmp, "survived")
	hook := "#!/bin/sh\n(while [ -d '" + filepath.ToSlash(repo) + "' ] && [ ! -e '" + filepath.ToSlash(release) + "' ]; do sleep 0.1; done; echo late; echo later; echo x >'" + filepath.ToSlash(survived) + "') &\n"
	if err := os.WriteFile(filepath.Join(repo, ".git", "hooks", "post-checkout"), []byte(hook), 0o755); err != nil {
		t.Fatal(err)
	}
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if _, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/left", BaseBranch: "main"}); err != nil {
		t.Fatal(err)
	}
	if ctx.Err() != nil {
		t.Fatal("create waited for the process its hook left behind")
	}
	if err := os.WriteFile(release, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if _, err := os.Stat(survived); err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the process left behind did not survive writing to git's output")
		}
	}
}
