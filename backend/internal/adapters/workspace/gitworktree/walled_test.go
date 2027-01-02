package gitworktree

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/box"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestDaemonGitRunsNothingFromARemovedCloudSandboxWorktree(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("the removed Cloud sandbox ran on macOS only")
	}
	git := requireGit(t)
	tmp, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	project := setupOriginClone(t, git, tmp)
	managed := filepath.Join(tmp, "managed")
	ws, err := New(Options{Binary: git, ManagedRoot: managed, RepoResolver: StaticRepoResolver{"proj": project}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	path, branch := filepath.Join(managed, box.Dir, "proj", "proj-1"), "ao/proj-1/root"
	private := box.Repo(path)
	runGit(t, git, tmp, "clone", "--quiet", "--shared", "--no-checkout", project, private)
	runGit(t, git, private, "worktree", "add", "--quiet", "-b", branch, path)
	writeFile(t, box.State(path), filepath.Base(box.Borrowed(path)), filepath.Join(project, ".git", "objects")+"\n")
	info := ports.WorkspaceInfo{Path: path, Branch: branch, SessionID: "proj-1", ProjectID: "proj", RepoPath: project}

	outside := filepath.Join(tmp, "outside")
	link := filepath.Join(private, ".git", "packed-refs")
	saved, err := os.ReadFile(link)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(link, outside); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if _, err := ws.run(ctx, git, "-C", private, "pack-refs", "--all"); err == nil {
		t.Fatal("pack-refs wrote through the agent's link")
	}
	if got, err := os.ReadFile(outside); err != nil || string(got) != string(saved) {
		t.Fatalf("git followed the agent's link out of the sandbox: %q %v", got, err)
	}
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(link, saved, 0o600); err != nil {
		t.Fatal(err)
	}

	ran := filepath.Join(tmp, "ran")
	nested := filepath.Join(path, "nested")
	commit := []string{"-c", "user.name=AO", "-c", "user.email=ao@example.com", "commit", "--quiet", "-m", "work"}
	runGit(t, git, tmp, "init", "--quiet", nested)
	writeFile(t, nested, ".gitattributes", "* filter=planted\n")
	writeFile(t, nested, "file.txt", "one\n")
	runGit(t, git, nested, "add", ".")
	runGit(t, git, nested, commit...)
	runGit(t, git, nested, "update-ref", "refs/remotes/origin/main", "HEAD")
	runGit(t, git, path, "add", "nested")
	runGit(t, git, path, commit...)
	head := gitOutput(t, git, path, "rev-parse", "HEAD")

	writeFile(t, path, "unsaved.txt", "keep\n")
	for planted, then := range map[string]string{"core.fsmonitor": "false", "filter.planted.clean": "cat"} {
		runGit(t, git, nested, "config", planted, "touch '"+ran+"' 2>/dev/null; "+then)
		writeFile(t, nested, "file.txt", "two\n")
		if err := ws.Destroy(ctx, info); !errors.Is(err, ports.ErrWorkspaceDirty) {
			t.Fatalf("Destroy with unsaved work = %v, want it refused", err)
		}
		if _, err := os.Stat(ran); err == nil {
			t.Fatalf("a refused Destroy ran the agent's %s outside the sandbox", planted)
		}
		writeFile(t, nested, "file.txt", "one\n")
	}
	if err := os.Remove(filepath.Join(path, "unsaved.txt")); err != nil {
		t.Fatalf("a refused Destroy lost unsaved work: %v", err)
	}
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatal(err)
	}
	ws.waitForDiscards()
	if left, err := filepath.Glob(filepath.Join(managed, box.Dir, discardedDirName+"*")); err != nil || len(left) != 0 {
		t.Fatalf("discarded folders remain: %q (%v)", left, err)
	}
	if _, err := os.Stat(ran); err == nil {
		t.Fatal("removing the worktree ran the agent's program outside the sandbox")
	}
	restored, err := ws.Restore(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "proj-1", Branch: branch, BaseBranch: "main", Path: path})
	if err != nil {
		t.Fatal(err)
	}
	if got := gitOutput(t, git, restored.Path, "rev-parse", "HEAD"); got != head {
		t.Fatalf("restored at %q, want the agent's commit %q", got, head)
	}
}
