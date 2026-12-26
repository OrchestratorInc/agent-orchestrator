package gitworktree

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestResolveDefaultBranchLocalNeverFetchesFromRemote(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	originURL := gitOutput(t, git, repo, "remote", "get-url", "origin")
	updater := filepath.Join(tmp, "updater")
	run(t, git, "clone", originURL, updater)
	runGit(t, git, updater, "config", "user.email", "ao@example.com")
	runGit(t, git, updater, "config", "user.name", "Ao Agents")
	if err := os.WriteFile(filepath.Join(updater, "fresh.txt"), []byte("fresh\n"), 0o644); err != nil {
		t.Fatalf("write fresh file: %v", err)
	}
	runGit(t, git, updater, "add", "fresh.txt")
	runGit(t, git, updater, "commit", "-m", "fresh")
	freshMain := gitOutput(t, git, updater, "rev-parse", "HEAD")
	runGit(t, git, updater, "push", "origin", "HEAD:main")
	staleMain := gitOutput(t, git, repo, "rev-parse", "refs/remotes/origin/main")
	if staleMain == freshMain {
		t.Fatal("test setup did not leave local origin/main stale")
	}

	target, err := ws.ResolveDefaultBranchLocal(context.Background(), repo, "")
	if err != nil {
		t.Fatalf("resolve local with cached remote HEAD: %v", err)
	}
	if target.BaseRef != "refs/remotes/origin/main" {
		t.Fatalf("base ref = %q, want the cached refs/remotes/origin/main", target.BaseRef)
	}
	if got := gitOutput(t, git, repo, "rev-parse", "refs/remotes/origin/main"); got != staleMain {
		t.Fatalf("local resolution fetched the remote: origin/main = %s, want untouched %s", got, staleMain)
	}

	runGit(t, git, repo, "remote", "set-head", "origin", "-d")
	if _, err := ws.ResolveDefaultBranchLocal(context.Background(), repo, ""); err == nil {
		t.Fatal("local resolution without a cached remote HEAD succeeded; it must not ask the remote")
	}
	if got := gitOutput(t, git, repo, "rev-parse", "refs/remotes/origin/main"); got != staleMain {
		t.Fatalf("local resolution without a cached HEAD fetched the remote: origin/main = %s, want untouched %s", got, staleMain)
	}
}

func TestCreateLocalOnlyFallsBackToSuppliedBaseWithoutCachedHead(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "repo"))
	baseSHA := gitOutput(t, git, repo, "rev-parse", "origin/main")
	runGit(t, git, repo, "remote", "set-head", "origin", "-d")
	runGit(t, git, repo, "remote", "set-url", "origin", filepath.Join(tmp, "gone.git"))
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "local", Branch: "ao/local", FreshBranch: true, BaseRef: baseSHA, LocalBaseOnly: true})
	if err != nil {
		t.Fatalf("create with a supplied base and no cached HEAD: %v", err)
	}
	if got := gitOutput(t, git, info.Path, "rev-parse", "HEAD"); got != baseSHA {
		t.Fatalf("worktree starts at %s, want the supplied base %s", got, baseSHA)
	}
}
