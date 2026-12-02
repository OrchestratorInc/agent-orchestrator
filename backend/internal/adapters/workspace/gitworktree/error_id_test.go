package gitworktree

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// errorIDFixture is a real clone with a managed root, for driving each place on
// the worktree start path into its failure.
type errorIDFixture struct {
	git, repo, managed string
	ws                 *Workspace
}

func newErrorIDFixture(t *testing.T) *errorIDFixture {
	t.Helper()
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "repo"))
	managed := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: managed, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	return &errorIDFixture{git: git, repo: repo, managed: ws.managedRoot, ws: ws}
}

// failGit makes the nth git command (1-based) whose arguments contain match
// fail the way git does: a commandError with git's output and a real exit
// status from a git run.
func (f *errorIDFixture) failGit(t *testing.T, match string, nth int32, output string) {
	t.Helper()
	exitErr := exec.Command(f.git, "-C", t.TempDir(), "rev-parse", "HEAD").Run() //nolint:gosec // G204: the test's own git
	var exit *exec.ExitError
	if !errors.As(exitErr, &exit) {
		t.Fatalf("could not make a git exit error: %v", exitErr)
	}
	actual := f.ws.run
	var seen atomic.Int32
	f.ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), match) && seen.Add(1) == nth {
			return []byte(output), commandError{args: append([]string{binary}, args...), output: output, err: exit}
		}
		return actual(ctx, binary, args...)
	}
}

func (f *errorIDFixture) worker(session, branch string) ports.WorkspaceConfig {
	return ports.WorkspaceConfig{ProjectID: "proj", SessionID: domain.SessionID(session), Kind: domain.KindWorker, Branch: branch, BaseBranch: "main"}
}

func requireID(t *testing.T, name string, err error, want errid.ID) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: no error, want %s", name, want)
	}
	if got, ok := errid.Of(err); !ok || got != want {
		t.Fatalf("%s: error %q has ID %q, want %s", name, err, got, want)
	}
}

// Every place on the worktree start path attaches its own ID, with the cause
// the failure shows. The HTTP hop is proven for every ID in service/session.
func TestCreatePlacesAttachTheirErrorID(t *testing.T) {
	ctx := context.Background()

	t.Run("ConfigValidate", func(t *testing.T) {
		f := newErrorIDFixture(t)
		_, err := f.ws.Create(ctx, f.worker("../escape", "ao/x"))
		requireID(t, "unsafe session id", err, errid.WorkspaceGitworktreeConfigValidateUnsafePath)
		_, err = f.ws.Create(ctx, f.worker("s1", ""))
		requireID(t, "no branch", err, errid.WorkspaceGitworktreeConfigValidate)
	})

	t.Run("RepoResolve", func(t *testing.T) {
		f := newErrorIDFixture(t)
		cfg := f.worker("s1", "ao/x")
		cfg.ProjectID = "unknown"
		_, err := f.ws.Create(ctx, cfg)
		requireID(t, "unknown project", err, errid.WorkspaceGitworktreeRepoResolve)
	})

	t.Run("WorktreeConfigEnable", func(t *testing.T) {
		f := newErrorIDFixture(t)
		f.ws.binary = filepath.Join(t.TempDir(), "no-such-git")
		_, err := f.ws.Create(ctx, f.worker("s1", "ao/x"))
		requireID(t, "git missing", err, errid.WorkspaceGitworktreeWorktreeConfigEnableBinaryMissing)
	})

	t.Run("BranchValidate", func(t *testing.T) {
		f := newErrorIDFixture(t)
		_, err := f.ws.Create(ctx, f.worker("s1", "bad..name"))
		if !errors.Is(err, ErrBranchInvalid) {
			t.Fatalf("err = %v, want ErrBranchInvalid", err)
		}
		requireID(t, "invalid name", err, errid.WorkspaceGitworktreeBranchValidateInvalidBranch)
	})

	t.Run("NewBranchCheck", func(t *testing.T) {
		f := newErrorIDFixture(t)
		cfg := f.worker("s1", "main")
		cfg.RequireNewBranch = true
		_, err := f.ws.Create(ctx, cfg)
		requireID(t, "branch exists", err, errid.WorkspaceGitworktreeNewBranchCheckBranchExists)
	})

	t.Run("PathBuild", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("needs a symlink")
		}
		f := newErrorIDFixture(t)
		if err := os.MkdirAll(f.managed, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(t.TempDir(), filepath.Join(f.managed, "proj")); err != nil {
			t.Fatal(err)
		}
		_, err := f.ws.Create(ctx, f.worker("s1", "ao/x"))
		requireID(t, "path outside the managed root", err, errid.WorkspaceGitworktreePathBuildUnsafePath)
	})

	t.Run("ExistingWorktreeCheck", func(t *testing.T) {
		f := newErrorIDFixture(t)
		f.failGit(t, "worktree list --porcelain", 1, "fatal: not a git repository (or any of the parent directories): .git")
		_, err := f.ws.Create(ctx, f.worker("s1", "ao/x"))
		requireID(t, "not a repository", err, errid.WorkspaceGitworktreeExistingWorktreeCheckNotARepo)

		f = newErrorIDFixture(t)
		if _, err := f.ws.Create(ctx, f.worker("s1", "ao/x")); err != nil {
			t.Fatal(err)
		}
		cfg := f.worker("s1", "ao/x")
		cfg.FreshBranch = true
		_, err = f.ws.Create(ctx, cfg)
		requireID(t, "prepared path exists", err, errid.WorkspaceGitworktreeExistingWorktreeCheckAlreadyExists)
	})

	t.Run("BaseRefsResolve", func(t *testing.T) {
		f := newErrorIDFixture(t)
		cfg := f.worker("s1", "ao/x")
		cfg.FreshBranch, cfg.BaseBranch = true, "no-such-default"
		_, err := f.ws.Create(ctx, cfg)
		requireID(t, "no base ref", err, errid.WorkspaceGitworktreeBaseRefsResolveRefMissing)
	})

	t.Run("StartPointResolve", func(t *testing.T) {
		f := newErrorIDFixture(t)
		cfg := f.worker("s1", "ao/x")
		cfg.FreshBranch, cfg.StartPoint = true, "no-such-ref"
		_, err := f.ws.Create(ctx, cfg)
		requireID(t, "missing start point", err, errid.WorkspaceGitworktreeStartPointResolveRefMissing)
	})

	t.Run("StartRefResolve", func(t *testing.T) {
		f := newErrorIDFixture(t)
		cfg := f.worker("s1", "ao/x")
		cfg.FreshBranch, cfg.StartRef = true, "no-such-ref"
		_, err := f.ws.Create(ctx, cfg)
		requireID(t, "missing start ref", err, errid.WorkspaceGitworktreeStartRefResolveRefMissing)
	})

	t.Run("WorktreeList", func(t *testing.T) {
		f := newErrorIDFixture(t)
		// The first listing is the existing-worktree check; the second is the add's.
		f.failGit(t, "worktree list --porcelain", 2, "fatal: detected dubious ownership in repository at '/repo'")
		_, err := f.ws.Create(ctx, f.worker("s1", "ao/x"))
		requireID(t, "unsafe repository", err, errid.WorkspaceGitworktreeWorktreeListUnsafeRepo)
	})

	t.Run("CheckoutConflictCheck", func(t *testing.T) {
		f := newErrorIDFixture(t)
		if _, err := f.ws.Create(ctx, f.worker("s1", "ao/shared")); err != nil {
			t.Fatal(err)
		}
		_, err := f.ws.Create(ctx, f.worker("s2", "ao/shared"))
		requireID(t, "checked out elsewhere", err, errid.WorkspaceGitworktreeCheckoutConflictCheckBranchExists)
	})

	t.Run("StaleRegistrationCheck", func(t *testing.T) {
		f := newErrorIDFixture(t)
		info, err := f.ws.Create(ctx, f.worker("s1", "ao/locked"))
		if err != nil {
			t.Fatal(err)
		}
		runGit(t, f.git, f.repo, "worktree", "lock", info.Path)
		if err := os.RemoveAll(info.Path); err != nil {
			t.Fatal(err)
		}
		// Create meets the locked registration in its existing-worktree check
		// first; the add's own check is the one Restore and workspace projects meet.
		_, err = f.ws.addWorktree(ctx, f.repo, info.Path, "ao/locked", "main", "", "", false, false)
		requireID(t, "locked and missing", err, errid.WorkspaceGitworktreeStaleRegistrationCheckLocked)
	})

	t.Run("OrphanedPathClear", func(t *testing.T) {
		f := newErrorIDFixture(t)
		path := filepath.Join(f.managed, "proj", "s1")
		if err := os.MkdirAll(path, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(path, "keep.txt"), []byte("keep"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := f.ws.Create(ctx, f.worker("s1", "ao/x"))
		requireID(t, "occupied path", err, errid.WorkspaceGitworktreeOrphanedPathClearAlreadyExists)
	})

	t.Run("LocalBranchCheck", func(t *testing.T) {
		f := newErrorIDFixture(t)
		runGit(t, f.git, f.repo, "branch", "feature")
		path := filepath.Join(f.managed, "proj", "s1")
		_, err := f.ws.addWorktree(ctx, f.repo, path, "feature", "main", "", "", true, true)
		requireID(t, "branch exists", err, errid.WorkspaceGitworktreeLocalBranchCheckBranchExists)
	})

	t.Run("WorktreeAddExistingBranch", func(t *testing.T) {
		f := newErrorIDFixture(t)
		runGit(t, f.git, f.repo, "branch", "feature")
		f.failGit(t, "worktree add", 1, "fatal: could not create leading directories of '/m/proj/s1/.git': Permission denied")
		_, err := f.ws.Create(ctx, f.worker("s1", "feature"))
		requireID(t, "permission denied", err, errid.WorkspaceGitworktreeWorktreeAddExistingBranchPermissionDenied)
	})

	t.Run("WorktreeAddNewBranch", func(t *testing.T) {
		f := newErrorIDFixture(t)
		f.failGit(t, "worktree add -b", 1, "fatal: cannot lock ref 'refs/heads/ao/x': 'refs/heads/ao' exists; cannot create 'refs/heads/ao/x'")
		_, err := f.ws.Create(ctx, f.worker("s1", "ao/x"))
		requireID(t, "ref clash", err, errid.WorkspaceGitworktreeWorktreeAddNewBranchRefConflict)
	})

	t.Run("RemoteBranchCheck", func(t *testing.T) {
		f := newErrorIDFixture(t)
		f.failGit(t, "origin/fresh", 1, "fatal: not a git repository (or any of the parent directories): .git")
		path := filepath.Join(f.managed, "proj", "s1")
		_, err := f.ws.addWorktree(ctx, f.repo, path, "fresh", "main", "origin/main", "", false, false)
		requireID(t, "not a repository", err, errid.WorkspaceGitworktreeRemoteBranchCheckNotARepo)
	})
}

// DEFAULT_BRANCH_UNRESOLVED is reworded here, which drops gitdefault's chain;
// the ID of the gitdefault place that failed must survive it.
func TestUnresolvedDefaultKeepsTheGitdefaultID(t *testing.T) {
	f := newErrorIDFixture(t)
	runGit(t, f.git, f.repo, "remote", "set-head", "origin", "-d")
	runGit(t, f.git, f.repo, "update-ref", "-d", "refs/remotes/origin/main")
	origin := filepath.Join(filepath.Dir(f.repo), "origin.git")
	if err := os.Rename(origin, origin+".offline"); err != nil {
		t.Fatal(err)
	}
	cfg := f.worker("s1", "ao/x")
	cfg.FreshBranch, cfg.BaseBranch = true, ""
	_, err := f.ws.Create(context.Background(), cfg)
	if !errors.Is(err, ErrDefaultBranchUnresolved) {
		t.Fatalf("err = %v, want ErrDefaultBranchUnresolved", err)
	}
	requireID(t, "remote gone", err, errid.GitdefaultLiveDefaultResolveRemoteNotFound)
}

// Cancellation and timeouts come first, whatever git printed.
func TestGitCauseOrder(t *testing.T) {
	for name, tc := range map[string]struct {
		err  error
		want errid.Cause
	}{
		"cancelled":          {errors.Join(context.Canceled, commandError{output: "fatal: Unable to create '.git/index.lock': File exists."}), errid.CauseCancelled},
		"refusal over git":   {errors.Join(ErrPathOccupied, commandError{output: "fatal: not a git repository"}), errid.CauseAlreadyExists},
		"read-only":          {commandError{output: "error: could not write config file: Read-only file system", err: errors.New("exit status 1")}, errid.CauseReadOnly},
		"lock file":          {commandError{output: "fatal: Unable to create '/r/.git/index.lock': File exists.", err: errors.New("exit status 128")}, errid.CauseLocked},
		"unknown git output": {commandError{output: "fatal: something new", err: errors.New("exit status 128")}, 0},
	} {
		if got := gitCause(tc.err); got != tc.want {
			t.Errorf("%s: gitCause = %d, want %d", name, got, tc.want)
		}
	}
}

// A multi-repo workspace's steps reach the same places as a single repo's.
func TestCreateWorkspaceProjectPlacesAttachTheirErrorID(t *testing.T) {
	ctx := context.Background()
	f := newErrorIDFixture(t)
	project := func(root string, repos ...ports.WorkspaceProjectRepoConfig) ports.WorkspaceProjectConfig {
		return ports.WorkspaceProjectConfig{ProjectID: "proj", SessionID: "s1", Kind: domain.KindWorker,
			Branch: "ao/x", BaseBranch: "main", RootRepoPath: root, Repos: repos}
	}

	_, err := f.ws.CreateWorkspaceProject(ctx, project(filepath.Join(t.TempDir(), "gone")))
	requireID(t, "root missing", err, errid.WorkspaceGitworktreeWorktreeListNotFound)

	notARepo := t.TempDir()
	_, err = f.ws.CreateWorkspaceProject(ctx, project(f.repo, ports.WorkspaceProjectRepoConfig{
		Name: "child", RepoPath: notARepo, RelativePath: "child",
	}))
	requireID(t, "child not a repository", err, errid.WorkspaceGitworktreeWorktreeListNotARepo)
}
