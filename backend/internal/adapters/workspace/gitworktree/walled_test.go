package gitworktree

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/box"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func TestWalledSessionNeverWritesTheProjectRepository(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	project := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": project}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	runGit(t, git, project, "branch", "ao/fix-login/root")
	runGit(t, git, project, "config", "http.https://example.com/.extraheader", "Authorization: hunter2")
	runGit(t, git, project, "remote", "add", "mirror", "https://me:hunter2@example.com/repo.git")
	refs := func() string {
		return gitOutput(t, git, project, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes", "refs/tags")
	}
	before := refs()

	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "proj-1", Branch: "ao/proj-1/root", BaseBranch: "main", Walled: true})
	if err != nil {
		t.Fatal(err)
	}
	private := box.Repo(box.Root(info.Path))
	if want, err := physicalAbs(project); err != nil || info.RepoPath != want {
		t.Fatalf("recorded repository = %q, want the project %q (%v)", info.RepoPath, want, err)
	}
	if got := gitOutput(t, git, info.Path, "rev-parse", "--path-format=absolute", "--git-common-dir"); got != filepath.Join(private, ".git") {
		t.Fatalf("worktree repository = %q, want %q", got, private)
	}
	if got, want := gitOutput(t, git, info.Path, "remote", "get-url", "origin"), gitOutput(t, git, project, "remote", "get-url", "origin"); got != want {
		t.Fatalf("origin = %q, want %q", got, want)
	}

	if got := gitOutput(t, git, info.Path, "remote", "get-url", "mirror"); got != "https://example.com/repo.git" {
		t.Fatalf("mirror = %q, want it without its login", got)
	}
	if settings, err := os.ReadFile(filepath.Join(private, ".git", "config")); err != nil || strings.Contains(string(settings), "hunter2") {
		t.Fatalf("the project's git secrets reached the wall: %v\n%s", err, settings)
	}

	if origin, err := os.ReadFile(box.Origin(box.Root(info.Path))); err != nil || string(origin) != gitOutput(t, git, project, "remote", "get-url", "origin") {
		t.Fatalf("recorded origin = %q (%v)", origin, err)
	}

	writeFile(t, info.Path, "agent.txt", "work\n")
	runGit(t, git, info.Path, "add", "agent.txt")
	runGit(t, git, info.Path, "-c", "user.name=AO", "-c", "user.email=ao@example.com", "commit", "-m", "agent work")
	commit := gitOutput(t, git, info.Path, "rev-parse", "HEAD")
	if err := exec.Command(git, "-C", project, "cat-file", "-e", commit).Run(); err == nil {
		t.Fatal("the agent's commit reached the project repository")
	}

	renamed, err := ws.RenameTaskBranch(ctx, ports.WorkspaceProjectInfo{Root: info}, "ao/fix-login/root")
	if err != nil {
		t.Fatal(err)
	}
	if renamed.Root.Branch != "ao/fix-login-2/root" {
		t.Fatalf("renamed to %q, want the name free in the project too", renamed.Root.Branch)
	}
	if got := gitOutput(t, git, info.Path, "branch", "--show-current"); got != renamed.Root.Branch {
		t.Fatalf("branch = %q, want %q", got, renamed.Root.Branch)
	}
	runGit(t, git, info.Path, "push", "origin", "HEAD")
	if after := refs(); after != before {
		t.Fatalf("project refs changed:\n%s\nwant:\n%s", after, before)
	}
	if _, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "proj-4", Branch: "ao/fix-login-4/root", BaseBranch: "main", Walled: true}); err != nil {
		t.Fatal(err)
	}
	for _, next := range []struct {
		session, want string
		walled        bool
	}{{"proj-2", "ao/fix-login-3/root", true}, {"proj-3", "ao/fix-login-5/root", false}} {
		other, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: domain.SessionID(next.session), Branch: "ao/" + next.session + "/root", BaseBranch: "main", Walled: next.walled})
		if err != nil {
			t.Fatal(err)
		}
		named, err := ws.RenameTaskBranch(ctx, ports.WorkspaceProjectInfo{Root: other}, "ao/fix-login/root")
		if err != nil {
			t.Fatal(err)
		}
		if named.Root.Branch != next.want {
			t.Fatalf("%s renamed to %q, want %q", next.session, named.Root.Branch, next.want)
		}
	}

	runGit(t, git, project, "-c", "user.name=AO", "-c", "user.email=ao@example.com", "commit", "--amend", "-m", "rewritten")
	runGit(t, git, project, "branch", "-f", "ao/fix-login/root", "HEAD")
	runGit(t, git, project, "update-ref", "-d", "refs/remotes/origin/main")
	runGit(t, git, project, "reflog", "expire", "--expire=now", "--all")
	runGit(t, git, project, "gc", "--quiet", "--prune=now")
	runGit(t, git, info.Path, "fsck", "--connectivity-only")

	if runtime.GOOS != "darwin" {
		return
	}
	outside := filepath.Join(tmp, "outside")
	writeFile(t, tmp, "outside", "keep\n")
	for _, link := range []string{gitOutput(t, git, info.Path, "rev-parse", "--path-format=absolute", "--git-path", "logs/HEAD"), filepath.Join(private, ".git", "packed-refs")} {
		saved, readErr := os.ReadFile(link)
		if err := os.RemoveAll(link); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, link); err != nil {
			t.Fatal(err)
		}
		_, _ = ws.moveBranches(ctx, []branchMove{{info.Path, renamed.Root.Branch, "ao/planted/root"}})
		_, _ = ws.moveBranches(ctx, []branchMove{{info.Path, "ao/planted/root", renamed.Root.Branch}})
		_, _ = ws.run(ctx, git, "-C", private, "pack-refs", "--all")
		if got, err := os.ReadFile(outside); err != nil || string(got) != "keep\n" {
			t.Fatalf("git followed the agent's link %s out of the wall: %q %v", link, got, err)
		}
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		if readErr == nil {
			if err := os.WriteFile(link, saved, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	runGit(t, git, info.Path, "symbolic-ref", "HEAD", "refs/heads/"+renamed.Root.Branch)
	ran := filepath.Join(tmp, "ran")
	nested := filepath.Join(info.Path, "nested")
	runGit(t, git, tmp, "init", "--quiet", nested)
	runGit(t, git, nested, "-c", "user.name=AO", "-c", "user.email=ao@example.com", "commit", "--allow-empty", "-m", "nested")
	runGit(t, git, info.Path, "add", "nested")
	runGit(t, git, info.Path, "-c", "user.name=AO", "-c", "user.email=ao@example.com", "commit", "-m", "nested")
	commit = gitOutput(t, git, info.Path, "rev-parse", "HEAD")
	runGit(t, git, nested, "config", "core.fsmonitor", "touch '"+ran+"' 2>/dev/null; false")
	writeFile(t, info.Path, "unsaved.txt", "keep\n")
	if err := ws.Destroy(ctx, renamed.Root); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("Destroy with unsaved work = %v, want it refused", err)
	}
	if err := os.Remove(filepath.Join(info.Path, "unsaved.txt")); err != nil {
		t.Fatalf("a refused Destroy lost unsaved work: %v", err)
	}
	if err := ws.Destroy(ctx, renamed.Root); err != nil {
		t.Fatal(err)
	}
	ws.waitForDiscards()
	if left, err := filepath.Glob(filepath.Join(tmp, "managed", box.Dir, discardedDirName+"*")); err != nil || len(left) != 0 {
		t.Fatalf("discarded walled folders remain: %q (%v)", left, err)
	}
	if _, err := os.Stat(ran); err == nil {
		t.Fatal("removing the worktree ran the agent's program outside the wall")
	}
	restored, err := ws.Restore(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "proj-1", Branch: renamed.Root.Branch, BaseBranch: "main", BaseRef: info.BaseRef, Path: info.Path})
	if err != nil {
		t.Fatal(err)
	}
	if got := gitOutput(t, git, restored.Path, "rev-parse", "HEAD"); got != commit {
		t.Fatalf("restored at %q, want the agent's commit %q", got, commit)
	}
}
