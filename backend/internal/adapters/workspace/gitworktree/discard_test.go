package gitworktree

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A worktree's ignored build output (node_modules and friends) is the bulk of
// what teardown has to unlink, and unlinking it inline is what pushed a kill
// past the daemon's request timeout. Destroy must return with the path already
// gone and the registration already pruned, leaving only the unlinking behind.
func TestDestroyDiscardsWorktreeWithoutUnlinkingInline(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	// Ignored, like a real session's dependency tree: git would delete it as
	// part of `worktree remove`, which is the cost being moved off the request.
	if err := ws.AddExclude(ctx, info, "deps/"); err != nil {
		t.Fatalf("add exclude: %v", err)
	}
	writeIgnoredTree(t, info.Path)

	inner := ws.run
	var calls []string
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		calls = append(calls, strings.Join(args, " "))
		return inner(ctx, binary, args...)
	}
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy: %v", err)
	}
	for _, call := range calls {
		if strings.Contains(call, "worktree remove") {
			t.Fatalf("Destroy shelled out to %q instead of discarding the directory", call)
		}
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worktree path after destroy = %v, want not exist", err)
	}
	records, err := ws.listRecords(ctx, repo)
	if err != nil {
		t.Fatalf("list records: %v", err)
	}
	if _, ok := findWorktree(records, info.Path); ok {
		t.Fatalf("worktree still registered after destroy")
	}

	ws.waitForDiscards()
	entries, err := os.ReadDir(ws.discardedRoot())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read discard root: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("discard root still holds %d entries after background removal", len(entries))
	}
}

// The discard path must not weaken the refusal that protects uncommitted agent
// work: a dirty worktree stays on disk, registered, and reported as dirty.
func TestDestroyDiscardStillRefusesDirtyWorktree(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := os.WriteFile(filepath.Join(info.Path, "in-progress.txt"), []byte("agent work"), 0o600); err != nil {
		t.Fatalf("seed dirty file: %v", err)
	}

	err = ws.Destroy(ctx, info)
	if !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("destroy error = %v, want ports.ErrWorkspaceDirty", err)
	}
	if _, statErr := os.Stat(filepath.Join(info.Path, "in-progress.txt")); statErr != nil {
		t.Fatalf("dirty worktree was not preserved: %v", statErr)
	}
	records, err := ws.listRecords(ctx, repo)
	if err != nil {
		t.Fatalf("list records: %v", err)
	}
	if _, ok := findWorktree(records, info.Path); !ok {
		t.Fatalf("dirty worktree lost its registration")
	}
}

// ForceDestroy has no refusal to honour, so it discards unconditionally, but
// it still owes the caller a path that is gone and a registration that is
// pruned by the time it returns.
func TestForceDestroyDiscardsWorktree(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := os.WriteFile(filepath.Join(info.Path, "in-progress.txt"), []byte("agent work"), 0o600); err != nil {
		t.Fatalf("seed dirty file: %v", err)
	}
	// Recording the git calls is what proves the fast path ran: a ForceDestroy
	// that fell through to `git worktree remove --force` would still leave the
	// path gone and pass every assertion below.
	inner := ws.run
	var calls []string
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		calls = append(calls, strings.Join(args, " "))
		return inner(ctx, binary, args...)
	}
	if err := ws.ForceDestroy(ctx, info); err != nil {
		t.Fatalf("force destroy: %v", err)
	}
	for _, call := range calls {
		if strings.Contains(call, "worktree remove") {
			t.Fatalf("ForceDestroy shelled out to %q instead of discarding the directory", call)
		}
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worktree path after force destroy = %v, want not exist", err)
	}
	records, err := ws.listRecords(ctx, repo)
	if err != nil {
		t.Fatalf("list records: %v", err)
	}
	if _, ok := findWorktree(records, info.Path); ok {
		t.Fatalf("worktree still registered after force destroy")
	}
	ws.waitForDiscards()
}

// A daemon that dies mid-removal leaves directories in the discard root that
// nothing else ever revisits. Construction is the one moment the root is known
// to be ours, so that is where the leftovers get collected.
func TestNewSweepsLeftoverDiscards(t *testing.T) {
	tmp := t.TempDir()
	root := filepath.Join(tmp, "managed")
	leftover := filepath.Join(root, discardedDirName, "sess-123-0")
	if err := os.MkdirAll(leftover, 0o755); err != nil {
		t.Fatalf("seed leftover: %v", err)
	}
	if err := os.WriteFile(filepath.Join(leftover, "stale.txt"), []byte("x"), 0o600); err != nil {
		t.Fatalf("seed leftover file: %v", err)
	}
	ws, err := New(Options{ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": tmp}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ws.waitForDiscards()
	if _, err := os.Stat(leftover); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("leftover discard after sweep = %v, want not exist", err)
	}
}

func writeIgnoredTree(t *testing.T, worktree string) {
	t.Helper()
	deps := filepath.Join(worktree, "deps", "pkg")
	if err := os.MkdirAll(deps, 0o755); err != nil {
		t.Fatalf("make deps: %v", err)
	}
	for _, name := range []string{"a.js", "b.js", "c.js"} {
		if err := os.WriteFile(filepath.Join(deps, name), []byte("x"), 0o600); err != nil {
			t.Fatalf("write dep %s: %v", name, err)
		}
	}
}

// Once the registration is pruned, restoring the directory would be a worse
// outcome than losing it: the next teardown would see an unregistered stray and
// delete it with no dirty check at all. The move only happens after a
// conclusive clean status, so letting it go costs nothing that is not already
// committed on the session branch.
func TestDiscardKeepsGoingWhenThePostPruneProbeFails(t *testing.T) {
	root := t.TempDir()
	repo := t.TempDir()
	ws, err := New(Options{ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	path := filepath.Join(ws.managedRoot, "proj", "sess")
	if err := mkdirFile(path, "committed.txt"); err != nil {
		t.Fatalf("seed path: %v", err)
	}
	listCalls := 0
	ws.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch {
		case strings.Contains(joined, "worktree list --porcelain"):
			listCalls++
			if listCalls > 1 {
				return nil, errors.New("git blew up after the prune")
			}
			return []byte("worktree " + path + "\nbranch refs/heads/feature/one\n"), nil
		case strings.Contains(joined, "status --porcelain"):
			return nil, nil
		default:
			return nil, nil
		}
	}

	if err := ws.Destroy(context.Background(), ports.WorkspaceInfo{Path: path, ProjectID: "proj", SessionID: "sess", Branch: "feature/one"}); err != nil {
		t.Fatalf("destroy: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("de-registered directory was restored to %q (err = %v); a later teardown would delete it unchecked", path, err)
	}
	ws.waitForDiscards()
}

// A project directory the user deleted turns every `git -C <repo> ...` in
// teardown into an opaque exit 128, which surfaced as a permanent
// "Internal server error" on delete and left the session in the sidebar
// forever. Teardown reports it as a typed refusal instead, so the caller can
// preserve the directory and still terminate the session.
func TestDestroyReportsAMissingProjectRepoAsUnavailable(t *testing.T) {
	for _, emptySource := range []bool{false, true} {
		for _, force := range []bool{false, true} {
			t.Run(fmt.Sprintf("emptySource=%v/force=%v", emptySource, force), func(t *testing.T) {
				git := requireGit(t)
				tmp := t.TempDir()
				parent := setupOriginClone(t, git, filepath.Join(tmp, "parent"))
				original := setupOriginClone(t, git, filepath.Join(tmp, "child"))
				repo := filepath.Join(parent, "child")
				if err := os.Rename(original, repo); err != nil {
					t.Fatal(err)
				}
				ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
				if err != nil {
					t.Fatal(err)
				}
				ctx := context.Background()
				info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
				if err != nil {
					t.Fatal(err)
				}
				info.RepoPath = repo
				if err := os.Rename(repo, filepath.Join(tmp, "moved")); err != nil {
					t.Fatal(err)
				}
				if emptySource {
					if err := os.Mkdir(repo, 0700); err != nil {
						t.Fatal(err)
					}
				}
				if force {
					err = ws.ForceDestroy(ctx, info)
				} else {
					err = ws.Destroy(ctx, info)
				}
				ws.waitForDiscards()
				if !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
					t.Errorf("destroy error = %v, want ports.ErrWorkspaceRepoUnavailable", err)
				}
				if _, statErr := os.Stat(info.Path); statErr != nil {
					t.Fatalf("unavailable source lost its worktree: %v", statErr)
				}
			})
		}
	}
}

// The move is not always possible. On Windows a PTY or agent child can still
// hold a handle on the worktree directory for a moment after the process is
// gone, and a rename against an open handle fails outright, so the fast path
// has to hand back to the git-driven teardown rather than give up. Simulated
// here by blocking the discard root with a file, which is the one failure mode
// that reproduces identically on every platform.
func TestDestroyFallsBackToGitWhenTheMoveIsImpossible(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	// A plain file where the discard root belongs: MkdirAll cannot create the
	// directory, so no rename is even attempted.
	if err := os.WriteFile(ws.pendingDiscardRoot(), []byte("not a directory"), 0o600); err != nil {
		t.Fatalf("block discard root: %v", err)
	}

	inner := ws.run
	var calls []string
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		calls = append(calls, strings.Join(args, " "))
		return inner(ctx, binary, args...)
	}
	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy: %v", err)
	}
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worktree path after fallback destroy = %v, want not exist", err)
	}
	var sawRemove bool
	for _, call := range calls {
		if strings.Contains(call, "worktree remove") {
			sawRemove = true
		}
	}
	if !sawRemove {
		t.Fatal("fallback did not reach `git worktree remove`; an impossible move must not silently skip teardown")
	}
	records, err := ws.listRecords(ctx, repo)
	if err != nil {
		t.Fatalf("list records: %v", err)
	}
	if _, ok := findWorktree(records, info.Path); ok {
		t.Fatal("worktree still registered after fallback destroy")
	}
}

// The git-driven teardown can be left with a directory it cannot unlink this
// run — on Windows a live agent process or scoped shell holds a handle on the
// worktree directory past the removal retry budget. git has already
// unregistered the directory by then, so nothing is being reconciled anymore;
// the failure must be typed as deferred rather than a generic teardown error,
// or `ao session kill` answers 500 and strands the session in the sidebar
// forever (#3408).
func TestDestroyDefersRemovalFailureWhenTheDirectoryStillExists(t *testing.T) {
	root := t.TempDir()
	repo := t.TempDir()
	ws, err := New(Options{ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	path := filepath.Join(ws.managedRoot, "proj", "sess")
	if err := mkdirFile(path, "stray.txt"); err != nil {
		t.Fatalf("seed stray path: %v", err)
	}
	shrinkRemoveAllRetry(t, 2)
	wedged := errors.New("The process cannot access the file because it is being used by another process")
	stubRemoveAll(t, func(string) error { return wedged })
	// Registration probes fail first so the discard fast path hands back to the
	// git-driven remove; afterwards the path is reported as unregistered but
	// still on disk, so the final removeAllWithRetry is the only remaining
	// teardown step — and it fails.
	listCalls := 0
	ws.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), "worktree list --porcelain") {
			listCalls++
			if listCalls == 1 {
				return nil, errors.New("git worktree list could not be asked")
			}
			return nil, nil
		}
		return nil, nil
	}

	err = ws.Destroy(context.Background(), ports.WorkspaceInfo{Path: path, ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
	if !errors.Is(err, ports.ErrWorkspaceDeferred) {
		t.Fatalf("destroy error = %v, want ports.ErrWorkspaceDeferred", err)
	}
	if !errors.Is(err, wedged) {
		t.Fatalf("destroy error = %v, want the underlying removal failure preserved", err)
	}
}

func TestDestroyDoesNotDeferPermanentRemovalFailure(t *testing.T) {
	root := t.TempDir()
	repo := t.TempDir()
	ws, err := New(Options{ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	path := filepath.Join(ws.managedRoot, "proj", "sess")
	if err := mkdirFile(path, "stray.txt"); err != nil {
		t.Fatalf("seed stray path: %v", err)
	}
	shrinkRemoveAllRetry(t, 2)
	removeAllRetryable = func(error) bool { return false }
	permanent := errors.New("permission denied")
	stubRemoveAll(t, func(string) error { return permanent })
	listCalls := 0
	ws.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), "worktree list --porcelain") {
			listCalls++
			if listCalls == 1 {
				return nil, errors.New("git worktree list could not be asked")
			}
			return nil, nil
		}
		return nil, nil
	}

	err = ws.Destroy(context.Background(), ports.WorkspaceInfo{Path: path, ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
	if !errors.Is(err, permanent) {
		t.Fatalf("destroy error = %v, want the permanent removal failure", err)
	}
	if errors.Is(err, ports.ErrWorkspaceDeferred) {
		t.Fatalf("destroy error = %v, permanent failure must not be deferred", err)
	}
}

func TestForceRemovalDoesNotPromiseDeferredCleanup(t *testing.T) {
	tests := []struct {
		name    string
		destroy func(*Workspace, string, string) error
	}{
		{
			name: "ForceDestroy",
			destroy: func(ws *Workspace, _, path string) error {
				return ws.ForceDestroy(context.Background(), ports.WorkspaceInfo{Path: path, ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
			},
		},
		{
			name: "forceDestroyPath",
			destroy: func(ws *Workspace, repo, path string) error {
				return ws.forceDestroyPath(context.Background(), repo, path)
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			repo := t.TempDir()
			ws, err := New(Options{ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatalf("new: %v", err)
			}
			path := filepath.Join(ws.managedRoot, "proj", "sess")
			if err := mkdirFile(path, "stray.txt"); err != nil {
				t.Fatalf("seed stray path: %v", err)
			}
			if err := os.WriteFile(ws.pendingDiscardRoot(), []byte("not a directory"), 0o600); err != nil {
				t.Fatalf("block discard root: %v", err)
			}
			shrinkRemoveAllRetry(t, 2)
			wedged := errors.New("sharing violation")
			stubRemoveAll(t, func(string) error { return wedged })
			ws.run = func(context.Context, string, ...string) ([]byte, error) { return nil, nil }

			err = tt.destroy(ws, repo, path)
			if !errors.Is(err, wedged) {
				t.Fatalf("force removal error = %v, want the underlying removal failure", err)
			}
			if errors.Is(err, ports.ErrWorkspaceDeferred) {
				t.Fatalf("force removal error = %v, must not promise a later cleanup retry", err)
			}
		})
	}
}

// Work that appears between the dirty probe and the delete must not be taken.
// The probe therefore runs against the directory after it has been moved aside:
// once the worktree path no longer resolves, nothing can add to what is about
// to be unlinked, so the state git reports is the state that gets deleted.
// Probing the live path first and deleting afterwards leaves exactly that gap.
func TestDirtyProbeRunsAgainstTheIsolatedDirectory(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ctx := context.Background()
	info, err := ws.Create(ctx, ports.WorkspaceConfig{ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	inner := ws.run
	var statusPaths []string
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		if joined := strings.Join(args, " "); strings.Contains(joined, "status --porcelain") {
			for i, a := range args {
				if a == "-C" && i+1 < len(args) {
					statusPaths = append(statusPaths, args[i+1])
				}
			}
		}
		return inner(ctx, binary, args...)
	}

	if err := ws.Destroy(ctx, info); err != nil {
		t.Fatalf("destroy: %v", err)
	}
	if len(statusPaths) == 0 {
		t.Fatal("no dirty probe ran; teardown must not delete a worktree it never checked")
	}
	for _, probed := range statusPaths {
		if probed == info.Path {
			t.Fatalf("dirty probe ran against the live worktree %q; anything written after it would be deleted unchecked", probed)
		}
		if !strings.HasPrefix(probed, ws.pendingDiscardRoot()) {
			t.Fatalf("dirty probe ran against %q, want a path under the discard root %q", probed, ws.pendingDiscardRoot())
		}
	}
	ws.waitForDiscards()
}

// A failed prune must leave both halves intact. Deleting the directory anyway
// reports failure while destroying the worktree and stranding its registration,
// and that dangling entry blocks the path from being reused.
func TestForceDestroyKeepsTheWorktreeWhenPruneFails(t *testing.T) {
	root := t.TempDir()
	repo := t.TempDir()
	ws, err := New(Options{ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	path := filepath.Join(ws.managedRoot, "proj", "sess")
	if err := mkdirFile(path, "keep.txt"); err != nil {
		t.Fatalf("seed path: %v", err)
	}
	ws.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), "worktree prune") {
			return nil, errors.New("prune exploded")
		}
		return nil, nil
	}

	err = ws.ForceDestroy(context.Background(), ports.WorkspaceInfo{Path: path, ProjectID: "proj", SessionID: "sess", Branch: "feature/one"})
	if err == nil || !strings.Contains(err.Error(), "prune") {
		t.Fatalf("force destroy error = %v, want the prune failure", err)
	}
	ws.waitForDiscards()
	if _, statErr := os.Stat(filepath.Join(path, "keep.txt")); statErr != nil {
		t.Fatalf("worktree must survive a failed prune so the caller can retry: %v", statErr)
	}
}

// Project removal now kills every live session of a project concurrently, and
// those kills all reach `git worktree` commands against the one shared repo.
// The per-repo teardown lock must serialize a single repo's destroy sequences
// (interleaved prune/remove/list writes to .git/worktrees would race) while
// leaving different repositories free to tear down in parallel.
func TestDestroySerializesGitCommandsPerRepository(t *testing.T) {
	root := t.TempDir()
	repoA := t.TempDir()
	repoB := t.TempDir()
	ws, err := New(Options{ManagedRoot: root, RepoResolver: StaticRepoResolver{"projA": repoA, "projB": repoB}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	var (
		mu           sync.Mutex
		active       = map[string]bool{}
		activeCount  int
		sawSameRepo  bool
		sawOtherRepo bool
	)
	ws.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
		repo := ""
		for i, a := range args {
			if a == "-C" && i+1 < len(args) {
				repo = args[i+1]
			}
		}
		mu.Lock()
		if activeCount > 0 {
			if active[repo] {
				sawSameRepo = true
			} else {
				sawOtherRepo = true
			}
		}
		active[repo] = true
		activeCount++
		mu.Unlock()
		time.Sleep(40 * time.Millisecond)
		mu.Lock()
		delete(active, repo)
		activeCount--
		mu.Unlock()
		return nil, nil
	}

	ctx := context.Background()
	seed := func(proj, sess string) string {
		p := filepath.Join(ws.managedRoot, proj, sess)
		if err := mkdirFile(p, "stray.txt"); err != nil {
			t.Fatalf("seed %s: %v", p, err)
		}
		return p
	}
	paths := []string{
		seed("projA", "sess-1"),
		seed("projA", "sess-2"),
		seed("projB", "sess-1"),
	}
	projects := []domain.ProjectID{"projA", "projA", "projB"}
	done := make(chan error, len(paths))
	for i, p := range paths {
		go func(i int, p string) {
			done <- ws.Destroy(ctx, ports.WorkspaceInfo{Path: p, ProjectID: projects[i], SessionID: "sess", Branch: "feature/one"})
		}(i, p)
	}
	for range paths {
		if err := <-done; err != nil {
			t.Fatalf("concurrent destroy: %v", err)
		}
	}
	ws.waitForDiscards()

	if sawSameRepo {
		t.Fatal("two git worktree sequences ran concurrently against the same repo")
	}
	if !sawOtherRepo {
		t.Fatal("git worktree sequences from different repos never overlapped; the lock is global, not per-repo")
	}
}

func TestRepoTeardownLockCanonicalizesRepositoryPath(t *testing.T) {
	repo := t.TempDir()
	alias := repo + string(os.PathSeparator)

	unlock, err := repoTeardownLock(repo)
	if err != nil {
		t.Fatalf("lock canonical repo path: %v", err)
	}

	started := make(chan struct{})
	acquired := make(chan struct{})
	errCh := make(chan error, 1)
	releaseAlias := make(chan struct{})
	go func() {
		close(started)
		aliasUnlock, err := repoTeardownLock(alias)
		if err != nil {
			errCh <- err
			return
		}
		close(acquired)
		<-releaseAlias
		aliasUnlock()
	}()
	<-started

	select {
	case err := <-errCh:
		unlock()
		t.Fatalf("lock equivalent repo path: %v", err)
	case <-acquired:
		close(releaseAlias)
		unlock()
		t.Fatal("equivalent repository paths acquired different teardown locks")
	case <-time.After(100 * time.Millisecond):
		// The equivalent spelling is blocked on the canonical repository lock.
	}

	unlock()
	select {
	case err := <-errCh:
		t.Fatalf("lock equivalent repo path: %v", err)
	case <-acquired:
		close(releaseAlias)
	case <-time.After(5 * time.Second):
		close(releaseAlias)
		t.Fatal("equivalent repository path did not acquire the released teardown lock")
	}
}

func TestDestroyPreservesSkippedChildWrittenBeforeMove(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, filepath.Join(tmp, "root"))
	if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("/missing\n"), 0600); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, repo, "add", ".gitignore")
	runGit(t, git, repo, "commit", "-m", "ignore skipped child")
	runGit(t, git, repo, "push", "origin", "HEAD:main")
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	info, err := ws.CreateWorkspaceProject(context.Background(), ports.WorkspaceProjectConfig{
		ProjectID: "proj", SessionID: "race", Kind: domain.KindWorker, Branch: "ao/skipped-race",
		FreshBranch: true, RootRepoPath: repo, BaseBranch: "main",
		Repos: []ports.WorkspaceProjectRepoConfig{{Name: "missing", RelativePath: "missing", RepoPath: filepath.Join(repo, "missing")}},
	})
	if err != nil {
		t.Fatal(err)
	}
	note := filepath.Join(info.Root.Path, "missing", "notes.txt")
	actualRun := ws.run
	lists := 0
	writeAt := 2
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		out, err := actualRun(ctx, binary, args...)
		if err == nil && strings.Contains(strings.Join(args, " "), "worktree list") {
			lists++
			if lists == writeAt {
				if err := os.MkdirAll(filepath.Dir(note), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(note, []byte("keep these notes"), 0600); err != nil {
					t.Fatal(err)
				}
			}
		}
		return out, err
	}
	for i, destroy := range []func() error{
		func() error { return ws.DestroyWorkspaceProject(context.Background(), info) },
		func() error { return ws.ForceDestroy(context.Background(), info.Root) },
	} {
		lists = 0
		if i == 1 {
			writeAt = 1
		}
		err = destroy()
		ws.waitForDiscards()
		if lists < writeAt {
			t.Fatal("late writer did not run")
		}
		if !errors.Is(err, ports.ErrWorkspaceDirty) {
			t.Fatalf("teardown after the late write = %v", err)
		}
		if data, err := os.ReadFile(note); err != nil || string(data) != "keep these notes" {
			t.Fatalf("late note lost: %q, %v", data, err)
		}
		if err := os.RemoveAll(filepath.Dir(note)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestForceDestroyWithSkippedChildRestoresCapturedEdits(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	cfg := ports.WorkspaceConfig{ProjectID: "proj", SessionID: "preserve-skipped", Branch: "feature/preserve-skipped"}
	info, err := ws.Create(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	info.SkippedChildren = map[string]string{"missing": filepath.Join(info.Path, "missing")}
	target := filepath.Join(info.Path, "preserved.txt")
	if err := os.WriteFile(target, []byte("captured edits\n"), 0600); err != nil {
		t.Fatal(err)
	}
	ref, err := ws.StashUncommitted(ctx, info)
	if err != nil || ref == "" {
		t.Fatalf("preserve: %s, %v", ref, err)
	}
	if err := ws.ForceDestroy(ctx, info); err != nil {
		t.Fatalf("remove captured edits with absent skipped child: %v", err)
	}
	ws.waitForDiscards()
	if _, err := os.Stat(info.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("captured dirty checkout retained: %v", err)
	}
	restored, err := ws.Restore(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := ws.ApplyPreserved(ctx, restored, ref); err != nil {
		t.Fatalf("replay onto clean checkout: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(restored.Path, "preserved.txt")); err != nil || string(data) != "captured edits\n" {
		t.Fatalf("restored edits = %q, %v", data, err)
	}
}

func TestSkippedAbsentRootNeverRemovesRecreatedFiles(t *testing.T) {
	for _, force := range []bool{false, true} {
		for _, recreate := range []bool{false, true} {
			t.Run(fmt.Sprintf("force=%v/recreate=%v", force, recreate), func(t *testing.T) {
				managed, repo := t.TempDir(), t.TempDir()
				ws, err := New(Options{ManagedRoot: managed, RepoResolver: StaticRepoResolver{"proj": repo}})
				if err != nil {
					t.Fatal(err)
				}
				root := filepath.Join(ws.managedRoot, "proj", "missing-root")
				note := filepath.Join(root, "missing", "notes.txt")
				ws.run = func(_ context.Context, _ string, args ...string) ([]byte, error) {
					joined := strings.Join(args, " ")
					if strings.Contains(joined, "worktree remove") {
						t.Error("absent skipped root reached filesystem removal")
					}
					if recreate && strings.Contains(joined, "worktree prune") {
						if err := os.MkdirAll(filepath.Dir(note), 0700); err != nil {
							t.Fatal(err)
						}
						if err := os.WriteFile(note, []byte("new writer"), 0600); err != nil {
							t.Fatal(err)
						}
					}
					return nil, nil
				}
				info := ports.WorkspaceInfo{Path: root, ProjectID: "proj", SessionID: "missing-root", SkippedChildren: map[string]string{"missing": filepath.Dir(note)}}
				if force {
					err = ws.ForceDestroy(context.Background(), info)
				} else {
					err = ws.Destroy(context.Background(), info)
				}
				ws.waitForDiscards()
				if recreate {
					if !errors.Is(err, ports.ErrWorkspaceDirty) {
						t.Fatalf("recreated root must retain cleanup ownership: %v", err)
					}
					if data, err := os.ReadFile(note); err != nil || string(data) != "new writer" {
						t.Fatalf("metadata cleanup removed recreated note: %q, %v", data, err)
					}
				} else if err != nil {
					t.Fatalf("absent root metadata cleanup: %v", err)
				}
			})
		}
	}
}

func TestFailedDiscardRestoreSurvivesRestart(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	opts := Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}}
	ws, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "restore-conflict", Branch: "feature/restore-conflict"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(info.Path, "protected.txt"), []byte("keep original"), 0600); err != nil {
		t.Fatal(err)
	}
	actualRun := ws.run
	ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
		out, err := actualRun(ctx, binary, args...)
		if strings.Contains(strings.Join(args, " "), "status --porcelain") {
			if err := os.MkdirAll(info.Path, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(info.Path, "replacement.txt"), []byte("keep replacement"), 0600); err != nil {
				t.Fatal(err)
			}
		}
		return out, err
	}
	err = ws.Destroy(context.Background(), info)
	if !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("dirty refusal = %v", err)
	}
	if !strings.Contains(err.Error(), "restore discarded worktree") {
		t.Errorf("restore failure not propagated: %v", err)
	}
	var protected string
	if err := filepath.WalkDir(ws.managedRoot, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Name() == "protected.txt" {
			protected = path
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if protected == "" {
		t.Fatal("protected file not retained after failed restore")
	}
	restarted, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	restarted.waitForDiscards()
	if data, err := os.ReadFile(protected); err != nil || string(data) != "keep original" {
		t.Fatalf("restart swept refused teardown: %q, %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(info.Path, "replacement.txt")); err != nil || string(data) != "keep replacement" {
		t.Fatalf("replacement root changed: %q, %v", data, err)
	}
}

func TestUncheckedDiscardSurvivesRestart(t *testing.T) {
	root, repo := t.TempDir(), t.TempDir()
	opts := Options{ManagedRoot: root, RepoResolver: StaticRepoResolver{"proj": repo}}
	ws, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(ws.managedRoot, "proj", "unchecked")
	if err := mkdirFile(original, "notes.txt"); err != nil {
		t.Fatal(err)
	}
	moved, ok := ws.discard(original)
	if !ok {
		t.Fatal("move failed")
	}
	restarted, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	restarted.waitForDiscards()
	if _, err := os.Stat(filepath.Join(moved, "notes.txt")); err != nil {
		t.Fatalf("restart removed unvalidated directory: %v", err)
	}
	validated, err := ws.recordValidatedRemoval(moved, original, repo)
	if err != nil {
		t.Fatal(err)
	}
	if err := ws.removeInBackground(validated); err != nil {
		t.Fatal(err)
	}
	ws.waitForDiscards()
	if _, err := os.Stat(moved); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("approved removal did not finish: %v", err)
	}
}

func TestValidatedDiscardRetriesAfterBlockedTrash(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	opts := Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}}
	ws, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "retry-trash", Branch: "feature/retry-trash"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ws.discardedRoot(), []byte("temporary blocker"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := ws.Destroy(context.Background(), info); err != nil {
		t.Fatal(err)
	}
	ws.waitForDiscards()
	if err := os.Remove(ws.discardedRoot()); err != nil {
		t.Fatal(err)
	}
	restarted, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	restarted.waitForDiscards()
	var leftover string
	if err := filepath.WalkDir(ws.managedRoot, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Name() == ".git" {
			leftover = path
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if leftover != "" {
		t.Fatalf("validated removal lost its restart retry: %s", leftover)
	}
}

func TestSkippedCleanupLiftsOnlyStaleAddLocks(t *testing.T) {
	for _, absent := range []bool{false, true} {
		for _, force := range []bool{false, true} {
			for _, reason := range []string{"initializing", "keep this worktree"} {
				t.Run(fmt.Sprintf("absent=%v/force=%v/reason=%s", absent, force, reason), func(t *testing.T) {
					git := requireGit(t)
					tmp := t.TempDir()
					repo := setupOriginClone(t, git, tmp)
					ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
					if err != nil {
						t.Fatal(err)
					}
					info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "locked-skipped", Branch: "feature/locked-skipped"})
					if err != nil {
						t.Fatal(err)
					}
					info.SkippedChildren = map[string]string{"missing": filepath.Join(info.Path, "missing")}
					runGit(t, git, repo, "worktree", "lock", "--reason", reason, info.Path)
					if absent {
						if err := os.RemoveAll(info.Path); err != nil {
							t.Fatal(err)
						}
					}
					if force {
						err = ws.ForceDestroy(context.Background(), info)
					} else {
						err = ws.Destroy(context.Background(), info)
					}
					ws.waitForDiscards()
					records, listErr := ws.listRecords(context.Background(), repo)
					if listErr != nil {
						t.Fatal(listErr)
					}
					rec, registered := findWorktree(records, info.Path)
					if reason == "initializing" {
						if err != nil || registered {
							t.Fatalf("stale add lock prevented cleanup: %v, registered=%v", err, registered)
						}
					} else if !errors.Is(err, ports.ErrWorkspaceLocked) || !registered || !rec.Locked {
						t.Fatalf("deliberate lock lost: err=%v registered=%v locked=%v", err, registered, rec.Locked)
					}
				})
			}
		}
	}
}

func TestValidationQueueFailureRetainsOriginalRetry(t *testing.T) {
	git := requireGit(t)
	tmp := t.TempDir()
	repo := setupOriginClone(t, git, tmp)
	opts := Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}}
	ws, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "record-failure", Branch: "feature/record-failure"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ws.validatedDiscardRoot(), []byte("temporary blocker"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := ws.Destroy(context.Background(), info); err == nil {
		t.Fatal("validation recording failure was hidden")
	}
	if _, err := os.Stat(info.Path); err != nil {
		t.Errorf("recording failure lost original cleanup handle: %v", err)
	}
	records, err := ws.listRecords(context.Background(), repo)
	if err != nil {
		t.Fatal(err)
	}
	if _, registered := findWorktree(records, info.Path); !registered {
		t.Error("registration was pruned before cleanup ownership was recorded")
	}
	if err := os.Remove(ws.validatedDiscardRoot()); err != nil {
		t.Fatal(err)
	}
	restarted, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	if err := restarted.Destroy(context.Background(), info); err != nil {
		t.Fatal(err)
	}
	restarted.waitForDiscards()
	var leftover string
	if err := filepath.WalkDir(ws.managedRoot, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Name() == ".git" {
			leftover = path
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if leftover != "" {
		t.Fatalf("retry through original handle left a worktree: %s", leftover)
	}
}

func TestSkippedTeardownPreservesGitFailures(t *testing.T) {
	for _, stage := range []string{"status", "prune", "force prune"} {
		t.Run(stage, func(t *testing.T) {
			git := requireGit(t)
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			ws, err := New(Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}})
			if err != nil {
				t.Fatal(err)
			}
			info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "git-failure", Branch: "feature/git-failure"})
			if err != nil {
				t.Fatal(err)
			}
			info.SkippedChildren = map[string]string{"missing": filepath.Join(info.Path, "missing")}
			injected := errors.New("injected Git I/O failure")
			actualRun := ws.run
			ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
				joined := strings.Join(args, " ")
				if stage == "status" && strings.Contains(joined, "status --porcelain") || stage != "status" && strings.Contains(joined, "worktree prune") {
					return nil, injected
				}
				return actualRun(ctx, binary, args...)
			}
			if stage == "force prune" {
				err = ws.ForceDestroy(context.Background(), info)
			} else {
				err = ws.Destroy(context.Background(), info)
			}
			if !errors.Is(err, injected) {
				t.Errorf("Git cause lost: %v", err)
			}
			if errors.Is(err, ports.ErrWorkspaceDirty) {
				t.Errorf("Git failure mislabeled as dirty: %v", err)
			}
			if _, err := os.Stat(info.Path); err != nil {
				t.Fatalf("failed teardown did not restore root: %v", err)
			}
			ws.waitForDiscards()
		})
	}
}

func TestRemovalJournalResumesInterruptedPrune(t *testing.T) {
	for _, state := range []string{"missing root", "recreated root", "incomplete record"} {
		t.Run(state, func(t *testing.T) {
			git := requireGit(t)
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			opts := Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}}
			ws, err := New(opts)
			if err != nil {
				t.Fatal(err)
			}
			info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "interrupted-prune", Branch: "feature/interrupted-prune"})
			if err != nil {
				t.Fatal(err)
			}
			moved, ok := ws.discard(info.Path)
			if !ok {
				t.Fatal("stage removal")
			}
			payload, err := ws.recordValidatedRemoval(moved, info.Path, repo)
			if err != nil {
				t.Fatal(err)
			}
			switch state {
			case "recreated root":
				if err := os.MkdirAll(info.Path, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(info.Path, "notes.txt"), []byte("keep recreated root"), 0600); err != nil {
					t.Fatal(err)
				}
			case "incomplete record":
				if err := os.WriteFile(filepath.Join(filepath.Dir(payload), discardRecordName), []byte("{"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			restarted, err := New(opts)
			if err != nil {
				t.Fatal(err)
			}
			restarted.waitForDiscards()
			_, payloadErr := os.Stat(payload)
			if state == "missing root" {
				if !errors.Is(payloadErr, os.ErrNotExist) {
					t.Fatalf("completed journal retained payload: %v", payloadErr)
				}
				records, err := restarted.listRecords(context.Background(), repo)
				if err != nil {
					t.Fatal(err)
				}
				if _, registered := findWorktree(records, info.Path); registered {
					t.Fatal("restart did not finish metadata pruning")
				}
			} else {
				if payloadErr != nil {
					t.Fatalf("unsafe restart lost recovery payload: %v", payloadErr)
				}
				if state == "recreated root" {
					if data, err := os.ReadFile(filepath.Join(info.Path, "notes.txt")); err != nil || string(data) != "keep recreated root" {
						t.Fatalf("recreated root lost: %q, %v", data, err)
					}
				}
			}
		})
	}
}

func TestFailedJournalRestoreNeverDeletesRecoveryEdits(t *testing.T) {
	for _, force := range []bool{false, true} {
		t.Run(fmt.Sprintf("force=%v", force), func(t *testing.T) {
			git := requireGit(t)
			tmp := t.TempDir()
			repo := setupOriginClone(t, git, tmp)
			opts := Options{Binary: git, ManagedRoot: filepath.Join(tmp, "managed"), RepoResolver: StaticRepoResolver{"proj": repo}}
			ws, err := New(opts)
			if err != nil {
				t.Fatal(err)
			}
			info, err := ws.Create(context.Background(), ports.WorkspaceConfig{ProjectID: "proj", SessionID: "manual-recovery", Branch: "feature/manual-recovery"})
			if err != nil {
				t.Fatal(err)
			}
			info.SkippedChildren = map[string]string{"missing": filepath.Join(info.Path, "missing")}
			actualRun := ws.run
			injected := errors.New("prune failed before restoration")
			ws.run = func(ctx context.Context, binary string, args ...string) ([]byte, error) {
				if strings.Contains(strings.Join(args, " "), "worktree prune") {
					if err := os.MkdirAll(info.Path, 0700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(info.Path, "replacement.txt"), []byte("new root"), 0600); err != nil {
						t.Fatal(err)
					}
					return nil, injected
				}
				return actualRun(ctx, binary, args...)
			}
			if force {
				err = ws.ForceDestroy(context.Background(), info)
			} else {
				err = ws.Destroy(context.Background(), info)
			}
			if !errors.Is(err, injected) {
				t.Fatalf("prune error = %v", err)
			}
			entries, err := os.ReadDir(ws.validatedDiscardRoot())
			if err != nil || len(entries) != 1 {
				t.Fatalf("recovery entries = %v, %v", entries, err)
			}
			payload := filepath.Join(ws.validatedDiscardRoot(), entries[0].Name(), discardPayloadName)
			recoveryEdit := filepath.Join(payload, "manual-edits.txt")
			if err := os.WriteFile(recoveryEdit, []byte("keep recovery edits"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.RemoveAll(info.Path); err != nil {
				t.Fatal(err)
			}
			restarted, err := New(opts)
			if err != nil {
				t.Fatal(err)
			}
			restarted.waitForDiscards()
			if data, err := os.ReadFile(recoveryEdit); err != nil || string(data) != "keep recovery edits" {
				t.Fatalf("restart deleted manual recovery edits: %q, %v", data, err)
			}
		})
	}
}
