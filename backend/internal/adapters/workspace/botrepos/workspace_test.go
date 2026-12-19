package botrepos

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/fspath"
)

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com",
		"GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.com")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func worktreePathKey(path string) string {
	path = fspath.ResolveInOrder(path)
	if runtime.GOOS == "windows" {
		return strings.ToLower(path)
	}
	return path
}

// registeredWorktrees reads exact paths rather than matching the display output.
func registeredWorktrees(t *testing.T, repo string) map[string]bool {
	t.Helper()
	paths := make(map[string]bool)
	for _, field := range strings.Split(git(t, repo, "worktree", "list", "--porcelain", "-z"), "\x00") {
		if path, ok := strings.CutPrefix(field, "worktree "); ok {
			paths[worktreePathKey(path)] = true
		}
	}
	return paths
}

func TestRegisteredWorktreesMatchesExactPaths(t *testing.T) {
	repo := newRepo(t, "repo")
	missing := filepath.Join(t.TempDir(), "worker with spaces")
	registered := missing + "-other"
	git(t, repo, "worktree", "add", "--detach", registered, "HEAD")
	if paths := registeredWorktrees(t, repo); !paths[worktreePathKey(registered)] || paths[worktreePathKey(missing)] {
		t.Fatalf("want only the exact linked path %q, got %v", registered, paths)
	}
}

func TestRegisteredWorktreesKeepsStaleRegistrationThroughTempAlias(t *testing.T) {
	repo := newRepo(t, "repo")
	physical := t.TempDir()
	alias := filepath.Join(t.TempDir(), "temp-alias")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skipf("cannot create a directory symlink: %v", err)
	}
	worktree := filepath.Join(alias, "worker with spaces")
	git(t, repo, "worktree", "add", "--detach", worktree, "HEAD")
	key := worktreePathKey(worktree)
	if paths := registeredWorktrees(t, repo); !paths[key] {
		t.Fatalf("aliased worktree not registered: want %q, got %v", key, paths)
	}

	// Removing the files alone is not enough: Git can still list this
	// registration until it is explicitly pruned.
	if err := os.RemoveAll(worktree); err != nil {
		t.Fatal(err)
	}
	if paths := registeredWorktrees(t, repo); !paths[key] {
		t.Fatalf("missing directory hid a stale registration: want %q, got %v", key, paths)
	}
	git(t, repo, "worktree", "prune", "--expire", "now")
	if paths := registeredWorktrees(t, repo); paths[key] {
		t.Fatalf("pruned worktree still registered: %v", paths)
	}
}

// newRepo makes a clone with one commit on main.
func newRepo(t *testing.T, name string) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	dir := filepath.Join(t.TempDir(), name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "add", ".")
	git(t, dir, "commit", "-q", "-m", "v1")
	return dir
}

func commit(t *testing.T, repo, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	git(t, repo, "commit", "-q", "-am", content)
}

func TestWorkerGetsABranchPerRepoInsideItsSessionFolder(t *testing.T) {
	ctx := context.Background()
	web, api := newRepo(t, "web"), newRepo(t, "api")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, err := w.SessionDir("bot-1", "s-1")
	if err != nil {
		t.Fatal(err)
	}
	branch := "orchestrator/s-1/root"
	placed, err := w.Ensure(ctx, folder, []Repo{
		{Name: "web", Path: web, Ref: "main", Branch: branch},
		{Name: "api", Path: api, Ref: "main", Branch: branch},
	})
	if err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if len(placed) != 2 || placed[0].Dir != filepath.Join(folder, "web") || placed[1].Dir != filepath.Join(folder, "api") {
		t.Fatalf("placed = %+v", placed)
	}
	for _, p := range placed {
		if got := git(t, p.Dir, "rev-parse", "--abbrev-ref", "HEAD"); got != branch {
			t.Fatalf("%s is on %q, want %q", p.Name, got, branch)
		}
	}

	// The folder going missing is repaired by Ensure, on the same branch.
	if err := os.RemoveAll(folder); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main", Branch: branch}}); err != nil {
		t.Fatalf("Ensure after folder removed: %v", err)
	}
	if got := git(t, filepath.Join(folder, "web"), "rev-parse", "--abbrev-ref", "HEAD"); got != branch {
		t.Fatalf("restored worktree on %q", got)
	}

	workerRepo := worktreePathKey(filepath.Join(folder, "web"))
	if paths := registeredWorktrees(t, web); !paths[workerRepo] {
		t.Fatalf("restored worktree was not registered: %v", paths)
	}
	if err := w.Destroy(ctx, folder, false); err != nil {
		t.Fatalf("Destroy: %v", err)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("session folder still there: %v", err)
	}
	if paths := registeredWorktrees(t, web); paths[workerRepo] {
		t.Fatalf("worktree still registered: %v", paths)
	}
	// The branch outlives the worktree; the work on it is kept.
	git(t, web, "rev-parse", "--verify", "refs/heads/"+branch)
}

func TestHomeCopiesAreDetachedAndRefreshToTheDefaultBranch(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "home")
	repos := []Repo{{Name: "web", Path: web, Ref: "main"}}
	if _, err := w.Ensure(ctx, folder, repos); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	copyDir := filepath.Join(folder, "web")
	if got := git(t, copyDir, "rev-parse", "--abbrev-ref", "HEAD"); got != "HEAD" {
		t.Fatalf("home copy is on branch %q, want detached", got)
	}

	commit(t, web, "v2\n")
	if err := w.Refresh(ctx, folder, repos); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(copyDir, "README.md")); string(got) != "v2\n" {
		t.Fatalf("home copy reads %q after refresh", got)
	}

	if err := w.RemoveRepo(ctx, folder, repos[0], true); err != nil {
		t.Fatalf("RemoveRepo: %v", err)
	}
	if _, err := os.Stat(copyDir); !os.IsNotExist(err) {
		t.Fatalf("copy still there: %v", err)
	}
	if err := w.RemoveRepo(ctx, folder, repos[0], true); err != nil {
		t.Fatalf("RemoveRepo of a missing copy: %v", err)
	}
	if _, err := os.Stat(folder); err != nil {
		t.Fatalf("home folder removed with its copy: %v", err)
	}
}

func TestDestroyKeepsUncommittedWorkUnlessForced(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "s-1")
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main", Branch: "b"}}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "web", "wip.txt"), []byte("wip"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
		t.Fatalf("Destroy of dirty worktree: err = %v, want ErrDirty", err)
	}
	if _, err := os.Stat(filepath.Join(folder, "web", "wip.txt")); err != nil {
		t.Fatalf("uncommitted work lost: %v", err)
	}
	if err := w.Destroy(ctx, folder, true); err != nil {
		t.Fatalf("forced Destroy: %v", err)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("folder still there: %v", err)
	}
}

func TestDestroyBotRemovesEverySessionAndUnregistersWorktrees(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	home, _ := w.SessionDir("bot-1", "home")
	worker, _ := w.SessionDir("bot-1", "s-1")
	other, _ := w.SessionDir("bot-2", "s-9")
	for _, f := range []struct {
		folder string
		repo   Repo
	}{
		{home, Repo{Name: "web", Path: web, Ref: "main"}},
		{worker, Repo{Name: "web", Path: web, Ref: "main", Branch: "w"}},
		{other, Repo{Name: "web", Path: web, Ref: "main", Branch: "o"}},
	} {
		if _, err := w.Ensure(ctx, f.folder, []Repo{f.repo}); err != nil {
			t.Fatal(err)
		}
	}
	homeRepo := worktreePathKey(filepath.Join(home, "web"))
	workerRepo := worktreePathKey(filepath.Join(worker, "web"))
	otherRepo := worktreePathKey(filepath.Join(other, "web"))
	if paths := registeredWorktrees(t, web); !paths[homeRepo] || !paths[workerRepo] || !paths[otherRepo] {
		t.Fatalf("expected home, worker, and other worktrees before deletion: %v", paths)
	}
	// Like archiving a session, deleting a bot never forces: a worker with
	// uncommitted changes keeps its folder, and the rest goes.
	wip := filepath.Join(worker, "web", "wip.txt")
	if err := os.WriteFile(wip, []byte("wip"), 0o644); err != nil {
		t.Fatal(err)
	}
	kept, err := w.DestroyBot(ctx, "bot-1")
	if err != nil || len(kept) != 1 || kept[0].Folder != worker || !errors.Is(kept[0].Err, ErrDirty) {
		t.Fatalf("DestroyBot with a dirty worker: kept=%+v err=%v", kept, err)
	}
	if _, err := os.Stat(wip); err != nil {
		t.Fatalf("uncommitted work lost: %v", err)
	}
	if _, err := os.Stat(home); !os.IsNotExist(err) {
		t.Fatalf("clean home folder still there: %v", err)
	}
	if paths := registeredWorktrees(t, web); paths[homeRepo] || !paths[workerRepo] || !paths[otherRepo] {
		t.Fatalf("worktrees after a delete that kept the dirty worker: %v", paths)
	}

	if err := os.Remove(wip); err != nil {
		t.Fatal(err)
	}
	if kept, err := w.DestroyBot(ctx, "bot-1"); err != nil || len(kept) != 0 {
		t.Fatalf("DestroyBot once clean: kept=%+v err=%v", kept, err)
	}
	if _, err := os.Stat(filepath.Dir(home)); !os.IsNotExist(err) {
		t.Fatalf("bot folder still there: %v", err)
	}
	if paths := registeredWorktrees(t, web); paths[homeRepo] || paths[workerRepo] || !paths[otherRepo] {
		t.Fatalf("worktrees after the clean delete: %v", paths)
	}
	if kept, err := w.DestroyBot(ctx, "bot-1"); err != nil || len(kept) != 0 {
		t.Fatalf("DestroyBot of a missing bot: kept=%+v err=%v", kept, err)
	}
}

func TestEnsureRefusesAFolderInTheWay(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "s-1")
	if err := os.MkdirAll(filepath.Join(folder, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Branch: "b"}}); err == nil || !strings.Contains(err.Error(), "in the way") {
		t.Fatalf("err = %v, want a folder-in-the-way error", err)
	}
}

func TestPathsStayInsideTheRoot(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "bots")
	w := New(root)
	for _, bad := range []string{"", ".", "..", "a/b", `a\b`} {
		if _, err := w.SessionDir(bad, "s"); err == nil {
			t.Fatalf("bot id %q accepted", bad)
		}
		if _, err := w.SessionDir("b", bad); err == nil {
			t.Fatalf("session id %q accepted", bad)
		}
	}
	outside := t.TempDir()
	if _, err := w.Ensure(ctx, outside, nil); err == nil {
		t.Fatal("Ensure outside the root accepted")
	}
	if err := w.Destroy(ctx, outside, true); err == nil {
		t.Fatal("Destroy outside the root accepted")
	}
	if err := w.Destroy(ctx, root, true); err == nil {
		t.Fatal("Destroy of the root itself accepted")
	}
	if _, err := os.Stat(outside); err != nil {
		t.Fatalf("outside folder touched: %v", err)
	}
}

// Ensure says which worktrees it made; Reconcile drops copies whose name was
// removed or now points at another clone, and leaves plain folders alone.
func TestReconcileDropsStaleCopiesAndEnsureReportsNewOnes(t *testing.T) {
	ctx := context.Background()
	web, api, other := newRepo(t, "web"), newRepo(t, "api"), newRepo(t, "other")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, err := w.SessionDir("bot-1", "home")
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Reconcile(ctx, folder, nil); err != nil {
		t.Fatalf("reconcile a missing folder: %v", err)
	}
	repos := []Repo{{Name: "web", Path: web, Ref: "main"}, {Name: "api", Path: api, Ref: "main"}}
	placed, err := w.Ensure(ctx, folder, repos)
	if err != nil || !placed[0].Created || !placed[1].Created {
		t.Fatalf("first ensure: %+v %v", placed, err)
	}
	if placed, err = w.Ensure(ctx, folder, repos); err != nil || placed[0].Created || placed[1].Created {
		t.Fatalf("second ensure reported new worktrees: %+v %v", placed, err)
	}
	if err := os.MkdirAll(filepath.Join(folder, "notes"), 0o750); err != nil {
		t.Fatal(err)
	}

	apiRepo := worktreePathKey(filepath.Join(folder, "api"))
	if paths := registeredWorktrees(t, api); !paths[apiRepo] {
		t.Fatalf("api copy was not registered before reconcile: %v", paths)
	}
	now := []Repo{{Name: "web", Path: other, Ref: "main"}}
	if err := w.Reconcile(ctx, folder, now); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	for _, name := range []string{"web", "api"} {
		if _, err := os.Stat(filepath.Join(folder, name)); !os.IsNotExist(err) {
			t.Fatalf("stale copy %s kept: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(folder, "notes")); err != nil {
		t.Fatalf("plain folder removed: %v", err)
	}
	if placed, err = w.Ensure(ctx, folder, now); err != nil || !placed[0].Created {
		t.Fatalf("ensure after reconcile: %+v %v", placed, err)
	}
	if !w.isWorktreeOf(ctx, filepath.Join(folder, "web"), other) {
		t.Fatal("web copy does not come from the new clone")
	}
	if registeredWorktrees(t, api)[apiRepo] {
		t.Fatal("removed copy still registered with api")
	}
}

// A bot repo added from a linked checkout keeps its copies across Ensure
// calls: they are matched to it through the shared git directory.
func TestEnsureReusesCopiesOfALinkedCheckout(t *testing.T) {
	ctx := context.Background()
	main := newRepo(t, "web")
	linked := filepath.Join(t.TempDir(), "web-linked")
	git(t, main, "worktree", "add", "-q", "-b", "feature", linked)
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, err := w.SessionDir("bot-1", "home")
	if err != nil {
		t.Fatal(err)
	}
	repos := []Repo{{Name: "web", Path: linked, Ref: "main"}}
	if _, err := w.Ensure(ctx, folder, repos); err != nil {
		t.Fatalf("first ensure: %v", err)
	}
	placed, err := w.Ensure(ctx, folder, repos)
	if err != nil || placed[0].Created {
		t.Fatalf("second ensure did not reuse the copy: %+v %v", placed, err)
	}
	if err := w.Reconcile(ctx, folder, repos); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(folder, "web")); err != nil {
		t.Fatalf("reconcile dropped a copy of the linked checkout: %v", err)
	}
}

// A copy is kept when its source checkout cannot be read for now: an unknown
// identity is not a mismatch.
func TestReconcileKeepsACopyWhoseSourceIsAway(t *testing.T) {
	ctx := context.Background()
	main := newRepo(t, "web")
	linked := filepath.Join(t.TempDir(), "web-linked")
	git(t, main, "worktree", "add", "-q", "-b", "feature", linked)
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, err := w.SessionDir("bot-1", "home")
	if err != nil {
		t.Fatal(err)
	}
	repos := []Repo{{Name: "web", Path: linked, Ref: "main"}}
	if _, err := w.Ensure(ctx, folder, repos); err != nil {
		t.Fatal(err)
	}
	away := linked + "-away"
	if err := os.Rename(linked, away); err != nil {
		t.Fatal(err)
	}
	if err := w.Reconcile(ctx, folder, repos); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if _, err := os.Stat(filepath.Join(folder, "web")); err != nil {
		t.Fatalf("copy removed while its source was away: %v", err)
	}
	if _, err := w.Ensure(ctx, folder, repos); err == nil || strings.Contains(err.Error(), "in the way") {
		t.Fatalf("ensure with the source away = %v, want the read error", err)
	}
	if err := os.Rename(away, linked); err != nil {
		t.Fatal(err)
	}
	if placed, err := w.Ensure(ctx, folder, repos); err != nil || placed[0].Created {
		t.Fatalf("ensure once the source is back: %+v %v", placed, err)
	}
}

// Reconcile never forces: a stale copy with uncommitted changes is kept and
// reported.
func TestReconcileKeepsADirtyStaleCopy(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, err := w.SessionDir("bot-1", "home")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main"}}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "web", "notes.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.Reconcile(ctx, folder, nil); !errors.Is(err, ErrDirty) {
		t.Fatalf("reconcile of a dirty dropped copy: err = %v, want ErrDirty", err)
	}
	if _, err := os.Stat(filepath.Join(folder, "web", "notes.txt")); err != nil {
		t.Fatalf("dirty copy removed: %v", err)
	}
}

// Refresh never forces: an edited home copy keeps its edit and its commit,
// and is reported as dirty; a clean one moves.
func TestRefreshKeepsLocalEdits(t *testing.T) {
	ctx := context.Background()
	web, api := newRepo(t, "web"), newRepo(t, "api")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, err := w.SessionDir("bot-1", "home")
	if err != nil {
		t.Fatal(err)
	}
	repos := []Repo{{Name: "web", Path: web, Ref: "main"}, {Name: "api", Path: api, Ref: "main"}}
	if _, err := w.Ensure(ctx, folder, repos); err != nil {
		t.Fatal(err)
	}
	edited := filepath.Join(folder, "web", "README.md")
	if err := os.WriteFile(edited, []byte("local edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	before := git(t, filepath.Join(folder, "web"), "rev-parse", "HEAD")
	commit(t, web, "v2\n")
	commit(t, api, "v2\n")
	if err := w.Refresh(ctx, folder, repos); !errors.Is(err, ErrDirty) {
		t.Fatalf("refresh with an edited copy: err = %v, want ErrDirty", err)
	}
	if got, _ := os.ReadFile(edited); string(got) != "local edit\n" {
		t.Fatalf("local edit lost: %q", got)
	}
	if got := git(t, filepath.Join(folder, "web"), "rev-parse", "HEAD"); got != before {
		t.Fatalf("edited copy moved from %s to %s", before, got)
	}
	if got, want := git(t, filepath.Join(folder, "api"), "rev-parse", "HEAD"), git(t, api, "rev-parse", "main"); got != want {
		t.Fatalf("clean copy at %s, want %s", got, want)
	}
}

// The agent works in the session folder, so Destroy removes only what
// Orchestrator put there and keeps the folder whole when the agent left
// anything else at its top level.
func TestDestroyKeepsAFolderHoldingTheAgentsOwnWork(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "s-1")
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main", Branch: "w"}}); err != nil {
		t.Fatal(err)
	}
	if err := w.Track(folder, func() error {
		return os.MkdirAll(filepath.Join(folder, ".claude", "skills"), 0o750)
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, SetupMarkerPrefix+"web"), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	notes := filepath.Join(folder, "notes.md")
	if err := os.WriteFile(notes, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
		t.Fatalf("Destroy with a loose file: %v", err)
	}
	if err := os.Remove(notes); err != nil {
		t.Fatal(err)
	}
	scratch := filepath.Join(folder, "scratch")
	if err := os.MkdirAll(scratch, 0o750); err != nil {
		t.Fatal(err)
	}
	git(t, scratch, "init", "-q")
	if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
		t.Fatalf("Destroy with a repo the agent made: %v", err)
	}
	// Nothing was torn down while the folder was kept.
	workerRepo := worktreePathKey(filepath.Join(folder, "web"))
	if !registeredWorktrees(t, web)[workerRepo] {
		t.Fatal("the placed worktree was removed from a kept folder")
	}
	if _, err := os.Stat(filepath.Join(folder, ".claude")); err != nil {
		t.Fatalf("prepared files removed from a kept folder: %v", err)
	}

	if err := os.RemoveAll(scratch); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, folder, false); err != nil {
		t.Fatalf("Destroy once only Orchestrator's entries are left: %v", err)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("folder still there: %v", err)
	}
	if registeredWorktrees(t, web)[workerRepo] {
		t.Fatal("worktree still registered")
	}
}

// A placed repo name that is no longer a worktree (the agent replaced it) is
// the agent's work too.
func TestDestroyKeepsAReplacedWorktree(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "s-1")
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main", Branch: "w"}}); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(folder, "web")
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	git(t, dir, "init", "-q")
	if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
		t.Fatalf("Destroy with a replaced worktree: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); err != nil {
		t.Fatalf("the agent's repo was removed: %v", err)
	}
}

// A file the agent writes inside a folder Orchestrator prepared is the
// agent's work too.
func TestDestroyKeepsAgentFilesInsidePreparedFolders(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "s-1")
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main", Branch: "w"}}); err != nil {
		t.Fatal(err)
	}
	settings := filepath.Join(folder, ".claude", "settings.json")
	if err := w.Track(folder, func() error {
		if err := os.MkdirAll(filepath.Dir(settings), 0o750); err != nil {
			return err
		}
		return os.WriteFile(settings, []byte("{}"), 0o600)
	}); err != nil {
		t.Fatal(err)
	}
	// Orchestrator's own file changing is fine; a new file is the agent's.
	if err := os.WriteFile(settings, []byte(`{"x":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	command := filepath.Join(folder, ".claude", "commands", "deploy.md")
	if err := os.MkdirAll(filepath.Dir(command), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(command, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
		t.Fatalf("Destroy with an agent file inside .claude: %v", err)
	}
	if _, err := os.Stat(command); err != nil {
		t.Fatalf("agent file removed: %v", err)
	}
	if err := os.RemoveAll(filepath.Dir(command)); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, folder, false); err != nil {
		t.Fatalf("Destroy with only Orchestrator's files: %v", err)
	}
}

// Reconcile drops only the copies Orchestrator placed; a worktree the agent
// added itself stays.
func TestReconcileLeavesWorktreesTheAgentMade(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "home")
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main"}}); err != nil {
		t.Fatal(err)
	}
	investigation := filepath.Join(folder, "investigation")
	git(t, web, "worktree", "add", "--detach", investigation, "main")
	if err := w.Reconcile(ctx, folder, nil); err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	if _, err := os.Stat(filepath.Join(folder, "web")); !os.IsNotExist(err) {
		t.Fatalf("dropped copy still there: %v", err)
	}
	if _, err := os.Stat(filepath.Join(investigation, ".git")); err != nil {
		t.Fatalf("the agent's worktree was removed: %v", err)
	}
}

// A session folder replaced by a symlink is refused, so nothing is placed or
// removed outside the root through it.
func TestSymlinkedSessionFolderIsRefused(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "s-1")
	if err := os.MkdirAll(filepath.Dir(folder), 0o750); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	keep := filepath.Join(outside, "keep.txt")
	if err := os.WriteFile(keep, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, folder); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main", Branch: "w"}}); err == nil {
		t.Fatal("Ensure through a symlinked session folder succeeded")
	}
	for _, force := range []bool{false, true} {
		if err := w.Destroy(ctx, folder, force); err == nil {
			t.Fatalf("Destroy(force=%v) through a symlinked session folder succeeded", force)
		}
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("file outside the root removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outside, "web")); !os.IsNotExist(err) {
		t.Fatalf("worktree placed outside the root: %v", err)
	}
}

// Attachments Orchestrator staged in a folder (with the spawn or a chat
// message) are its own: they never keep the folder. Anything else the agent
// puts beside them in .ao still does.
func TestDestroyRemovesStagedAttachments(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "s-1")
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main", Branch: "w"}}); err != nil {
		t.Fatal(err)
	}
	shot := filepath.Join(folder, ".ao", "attachments", "shot.png")
	if err := os.MkdirAll(filepath.Dir(shot), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(shot, []byte("png"), 0o600); err != nil {
		t.Fatal(err)
	}
	notes := filepath.Join(folder, ".ao", "notes.md")
	if err := os.WriteFile(notes, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
		t.Fatalf("Destroy with the agent's file in .ao: %v", err)
	}
	if err := os.Remove(notes); err != nil {
		t.Fatal(err)
	}
	workerRepo := worktreePathKey(filepath.Join(folder, "web"))
	if paths := registeredWorktrees(t, web); !paths[workerRepo] {
		t.Fatalf("worktree was not registered before removing staged attachments: %v", paths)
	}
	if err := w.Destroy(ctx, folder, false); err != nil {
		t.Fatalf("Destroy with only staged attachments: %v", err)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("folder still there: %v", err)
	}
	if registeredWorktrees(t, web)[workerRepo] {
		t.Fatal("worktree still registered")
	}
}

// A scratch folder is torn down by the scratch workspace, which does not read
// Track's record, so ReleaseOwned first removes what Orchestrator made and the
// record itself, keeping any entry the agent wrote inside.
func TestReleaseOwnedRemovesWhatTrackRecorded(t *testing.T) {
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "s-1")
	if err := os.MkdirAll(folder, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := w.Track(folder, func() error {
		if err := os.MkdirAll(filepath.Join(folder, ".claude", "skills", "x"), 0o750); err != nil {
			return err
		}
		return os.MkdirAll(filepath.Join(folder, ".agents"), 0o750)
	}); err != nil {
		t.Fatal(err)
	}
	notes := filepath.Join(folder, ".claude", "notes.md")
	if err := os.WriteFile(notes, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.ReleaseOwned(folder); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(folder, ".agents")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf(".agents should be gone: %v", err)
	}
	if _, err := os.Stat(notes); err != nil {
		t.Fatalf("the agent's file inside .claude was removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(folder, ownedFile)); err != nil {
		t.Fatalf("the record must stay while .claude is kept: %v", err)
	}

	if err := os.Remove(notes); err != nil {
		t.Fatal(err)
	}
	if err := w.ReleaseOwned(folder); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(folder)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("folder still holds %v", entries)
	}
}

// REPOS.md is Orchestrator's: each write replaces it whole, an edit the
// agent made is overwritten, and Destroy removes it (and a temporary file a
// write left behind) without calling the folder dirty.
func TestReposFileIsReplacedAndRemovedAsOrchestrators(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "home")
	if err := w.WriteReposFile(folder, []byte("# Repos\n- web\n")); err != nil {
		t.Fatalf("WriteReposFile into a new folder: %v", err)
	}
	if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main"}}); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	path := filepath.Join(folder, ReposFile)
	if err := os.WriteFile(path, []byte("edited by the agent\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.WriteReposFile(folder, []byte("# Repos\n- web\n- api\n")); err != nil {
		t.Fatalf("WriteReposFile again: %v", err)
	}
	if got, _ := os.ReadFile(path); string(got) != "# Repos\n- web\n- api\n" {
		t.Fatalf("REPOS.md = %q after a rewrite", got)
	}
	entries, err := os.ReadDir(folder)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), reposFileTemp) {
			t.Fatalf("temporary file %s left after a write", entry.Name())
		}
	}
	// A write interrupted before its rename leaves a temporary file.
	if err := os.WriteFile(filepath.Join(folder, reposFileTemp+"123"), []byte("half"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, folder, false); err != nil {
		t.Fatalf("Destroy with REPOS.md: %v", err)
	}
	if _, err := os.Stat(folder); !os.IsNotExist(err) {
		t.Fatalf("home folder still there: %v", err)
	}
}

func TestWriteReposFileRefusesAFolderOutsideTheRoot(t *testing.T) {
	w := New(filepath.Join(t.TempDir(), "bots"))
	if err := w.WriteReposFile(t.TempDir(), []byte("x")); err == nil {
		t.Fatal("WriteReposFile wrote outside the bots folder")
	}
}

// Only regular files count as Orchestrator's bookkeeping: a folder the agent
// made under a bookkeeping name is its work, so Destroy keeps the folder.
func TestDestroyKeepsAnAgentFolderWithABookkeepingName(t *testing.T) {
	ctx := context.Background()
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "home")
	if err := w.WriteReposFile(folder, []byte("# Repos\n")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{reposFileTemp + "notes", ReposFile + "-dir-check", SetupMarkerPrefix + "web"} {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(folder, name)
			if name == ReposFile+"-dir-check" {
				// REPOS.md itself replaced by a folder.
				if err := os.Remove(filepath.Join(folder, ReposFile)); err != nil && !os.IsNotExist(err) {
					t.Fatal(err)
				}
				dir = filepath.Join(folder, ReposFile)
			}
			if err := os.MkdirAll(dir, 0o750); err != nil {
				t.Fatal(err)
			}
			notes := filepath.Join(dir, "notes.md")
			if err := os.WriteFile(notes, []byte("mine"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
				t.Fatalf("Destroy with a %s folder: err = %v, want ErrDirty", name, err)
			}
			if _, err := os.Stat(notes); err != nil {
				t.Fatalf("agent's notes removed: %v", err)
			}
			if err := os.RemoveAll(dir); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// REPOS.md is Orchestrator's only where it wrote it (a home folder). A
// worker's own REPOS.md, or a file named like its temporary file, is the
// agent's work: Destroy keeps the folder.
func TestDestroyKeepsAReposFileOrchestratorDidNotWrite(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))
	for _, name := range []string{ReposFile, reposFileTemp + "draft"} {
		t.Run(name, func(t *testing.T) {
			folder, _ := w.SessionDir("bot-1", "worker-"+strings.TrimPrefix(name, "."))
			if _, err := w.Ensure(ctx, folder, []Repo{{Name: "web", Path: web, Ref: "main", Branch: "w-" + strings.TrimPrefix(name, ".")}}); err != nil {
				t.Fatalf("Ensure: %v", err)
			}
			path := filepath.Join(folder, name)
			if err := os.WriteFile(path, []byte("my notes\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
				t.Fatalf("Destroy with a worker's %s: err = %v, want ErrDirty", name, err)
			}
			if got, err := os.ReadFile(path); err != nil || string(got) != "my notes\n" {
				t.Fatalf("worker's %s = %q, %v; want it kept", name, got, err)
			}
		})
	}
}

// A write that fails claims nothing: a REPOS.md already there that
// Orchestrator did not write stays the agent's, and Destroy keeps it.
func TestWriteReposFileFailureKeepsTheAgentsFile(t *testing.T) {
	ctx := context.Background()
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "home")
	if err := os.MkdirAll(folder, 0o750); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(folder, ReposFile)
	if err := os.WriteFile(path, []byte("agent notes\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// A read-only folder makes the temporary file fail; the record is
	// written first, so it is made writable only for that.
	if err := updateOwned(folder, func(*owned) {}); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(folder, 0o500); err != nil {
		t.Fatal(err)
	}
	ownedPath := filepath.Join(folder, ownedFile)
	if err := os.Chmod(ownedPath, 0o600); err != nil {
		t.Fatal(err)
	}
	err := w.WriteReposFile(folder, []byte("# Repos\n"))
	if chmodErr := os.Chmod(folder, 0o750); chmodErr != nil {
		t.Fatal(chmodErr)
	}
	if err == nil {
		t.Skip("folder permissions do not stop writes here (running as root?)")
	}
	if o, err := readOwned(folder); err != nil || o.ReposFile {
		t.Fatalf("after a failed write: reposFile=%v err=%v; want no claim", o.ReposFile, err)
	}
	if err := w.Destroy(ctx, folder, false); !errors.Is(err, ErrDirty) {
		t.Fatalf("Destroy after a failed write: err = %v, want ErrDirty", err)
	}
	if got, _ := os.ReadFile(path); string(got) != "agent notes\n" {
		t.Fatalf("agent's REPOS.md = %q", got)
	}
}

// The claim is made only after a write succeeds and is never cleared by a
// later write that fails, so a failed write cannot undo a claim another
// write made.
func TestWriteReposFileFailureKeepsAnEarlierClaim(t *testing.T) {
	w := New(filepath.Join(t.TempDir(), "bots"))
	folder, _ := w.SessionDir("bot-1", "home")
	if err := w.WriteReposFile(folder, []byte("# Repos\n")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(folder, 0o500); err != nil {
		t.Fatal(err)
	}
	err := w.WriteReposFile(folder, []byte("# Repos\n- web\n"))
	if chmodErr := os.Chmod(folder, 0o750); chmodErr != nil {
		t.Fatal(chmodErr)
	}
	if err == nil {
		t.Skip("folder permissions do not stop writes here (running as root?)")
	}
	if o, err := readOwned(folder); err != nil || !o.ReposFile {
		t.Fatalf("after a failed write: reposFile=%v err=%v; want the earlier claim kept", o.ReposFile, err)
	}
	if err := w.Destroy(context.Background(), folder, false); err != nil {
		t.Fatalf("Destroy of the home folder: %v", err)
	}
}

func TestObjectiveFileIsOrchestratorsOnlyWhereItWroteIt(t *testing.T) {
	ctx := context.Background()
	web := newRepo(t, "web")
	w := New(filepath.Join(t.TempDir(), "bots"))

	home, _ := w.SessionDir("bot-1", "home")
	if err := w.WriteObjectiveFile(home, []byte("# Objective\n\nShip v1\n")); err != nil {
		t.Fatalf("WriteObjectiveFile: %v", err)
	}
	path := filepath.Join(home, ObjectiveFile)
	if err := os.WriteFile(path, []byte("edited by the agent\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.WriteObjectiveFile(home, []byte("# Objective\n\nShip v2\n")); err != nil {
		t.Fatalf("WriteObjectiveFile again: %v", err)
	}
	if got, _ := os.ReadFile(path); string(got) != "# Objective\n\nShip v2\n" {
		t.Fatalf("OBJECTIVE.md = %q after a rewrite", got)
	}
	if err := os.WriteFile(filepath.Join(home, objectiveFileTemp+"1"), []byte("half"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, home, false); err != nil {
		t.Fatalf("Destroy with OBJECTIVE.md: %v", err)
	}
	if _, err := os.Stat(home); !os.IsNotExist(err) {
		t.Fatalf("home folder still there: %v", err)
	}

	worker, _ := w.SessionDir("bot-1", "worker")
	if _, err := w.Ensure(ctx, worker, []Repo{{Name: "web", Path: web, Ref: "main", Branch: "w-objective"}}); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	mine := filepath.Join(worker, ObjectiveFile)
	if err := os.WriteFile(mine, []byte("my notes\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := w.Destroy(ctx, worker, false); !errors.Is(err, ErrDirty) {
		t.Fatalf("Destroy with a worker's OBJECTIVE.md: err = %v, want ErrDirty", err)
	}
	if got, err := os.ReadFile(mine); err != nil || string(got) != "my notes\n" {
		t.Fatalf("worker's OBJECTIVE.md = %q, %v; want it kept", got, err)
	}
}

func TestErrorOriginStack(t *testing.T) {
	_, err := New(t.TempDir()).BotDir("../escape")
	errorstest.RequireStackless(t, ErrDirty)
	errorstest.RequireOriginStack(t, err, "adapters/workspace/botrepos")
}
