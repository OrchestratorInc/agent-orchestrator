package gitworktree

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

// fakeOrigin fakes a clone of origin whose remote HEAD is main. cached is
// whether Git has cached that HEAD (refs/remotes/origin/HEAD) and present
// whether refs/remotes/origin/main exists; a fetch and a HEAD update set them.
// A background lookup calls it from another goroutine, so it locks.
type fakeOrigin struct {
	mu       sync.Mutex
	cached   bool
	present  bool
	lsRemote int
	fetches  int
	// advertised is the branch the remote names as HEAD; empty means main.
	advertised string
}

func (o *fakeOrigin) counts() (lsRemote, fetches int) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.lsRemote, o.fetches
}

func (o *fakeOrigin) runner(t *testing.T) commandRunner {
	t.Helper()
	exitOne := exitStatusOne(t)
	return func(_ context.Context, _ string, args ...string) ([]byte, error) {
		o.mu.Lock()
		defer o.mu.Unlock()
		joined := strings.Join(args, " ")
		switch {
		case strings.HasSuffix(joined, " remote"):
			return []byte("origin\n"), nil
		case strings.Contains(joined, "config --get checkout.defaultRemote"):
			return nil, commandError{args: args, err: exitOne}
		case strings.Contains(joined, "ls-remote --symref -- origin HEAD"):
			o.lsRemote++
			advertised := o.advertised
			if advertised == "" {
				advertised = "main"
			}
			return []byte("ref: refs/heads/" + advertised + "\tHEAD\nabc123\tHEAD\n"), nil
		case strings.Contains(joined, " fetch "):
			o.fetches++
			o.present = true
			return nil, nil
		case strings.Contains(joined, "symbolic-ref --quiet refs/remotes/origin/HEAD"):
			if !o.cached {
				return nil, commandError{args: args, err: exitOne}
			}
			return []byte("refs/remotes/origin/main\n"), nil
		case strings.Contains(joined, "symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main"):
			o.cached = true
			return nil, nil
		case strings.Contains(joined, "rev-parse --verify --quiet refs/remotes/origin/main"):
			if !o.present {
				return nil, commandError{args: args, err: exitOne}
			}
			return []byte("abc123\n"), nil
		default:
			return nil, nil
		}
	}
}

func newAutoDefaultWorkspace(t *testing.T, origin *fakeOrigin) (*Workspace, string) {
	t.Helper()
	// The resolved path, as a project's repository arrives in production. On
	// macOS t.TempDir() is under the /var symlink, and the recheck window is
	// keyed by the resolved path, so a raw path would never match it.
	repo, err := physicalAbs(t.TempDir())
	if err != nil {
		t.Fatalf("repo path: %v", err)
	}
	ws, err := New(Options{ManagedRoot: t.TempDir(), RepoResolver: StaticRepoResolver{"proj": repo}})
	if err != nil {
		t.Fatalf("new: %v", err)
	}
	ws.run = origin.runner(t)
	t.Cleanup(ws.waitForHeadRefreshes)
	return ws, repo
}

func TestResolveDefaultBranchAnswersFromCacheAndLooksUpInBackground(t *testing.T) {
	origin := &fakeOrigin{cached: true, present: true}
	ws, repo := newAutoDefaultWorkspace(t, origin)
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	ws.now = func() time.Time { return now }

	first, err := ws.ResolveDefaultBranch(context.Background(), repo, "")
	if err != nil {
		t.Fatalf("first resolve: %v", err)
	}
	if first.BaseRef != "refs/remotes/origin/main" || first.Fetched {
		t.Fatalf("first resolve = %#v, want cached origin/main left for the caller to fetch", first)
	}
	ws.waitForHeadRefreshes()
	if lsRemote, fetches := origin.counts(); lsRemote != 1 || fetches != 0 {
		t.Fatalf("background lookup ran ls-remote %d and fetch %d times, want 1 and 0 for a branch already present", lsRemote, fetches)
	}

	now = now.Add(automaticDefaultRecheck - time.Minute)
	if _, err := ws.ResolveDefaultBranch(context.Background(), repo, ""); err != nil {
		t.Fatalf("second resolve: %v", err)
	}
	ws.waitForHeadRefreshes()
	if lsRemote, _ := origin.counts(); lsRemote != 1 {
		t.Fatalf("resolve inside the window ran ls-remote %d times, want no new lookup", lsRemote)
	}

	now = now.Add(2 * time.Minute)
	third, err := ws.ResolveDefaultBranch(context.Background(), repo, "")
	if err != nil {
		t.Fatalf("third resolve: %v", err)
	}
	if third.BaseRef != "refs/remotes/origin/main" || third.Fetched {
		t.Fatalf("resolve after the window = %#v, want the cached answer at once", third)
	}
	ws.waitForHeadRefreshes()
	if lsRemote, fetches := origin.counts(); lsRemote != 2 || fetches != 0 {
		t.Fatalf("after the window ran ls-remote %d and fetch %d times, want a second background lookup only", lsRemote, fetches)
	}
}

func TestResolveDefaultBranchWaitsForLiveLookupWithoutCache(t *testing.T) {
	origin := &fakeOrigin{}
	ws, repo := newAutoDefaultWorkspace(t, origin)

	got, err := ws.ResolveDefaultBranch(context.Background(), repo, "")
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if got.BaseRef != "refs/remotes/origin/main" || !got.Fetched {
		t.Fatalf("resolve = %#v, want live origin/main that was fetched", got)
	}
	if lsRemote, fetches := origin.counts(); lsRemote != 1 || fetches != 1 {
		t.Fatalf("resolve ran ls-remote %d and fetch %d times, want 1 and 1", lsRemote, fetches)
	}
}

func TestWorktreeRefsReuseTheRefreshLookup(t *testing.T) {
	origin := &fakeOrigin{cached: true, present: true}
	ws, repo := newAutoDefaultWorkspace(t, origin)

	if _, err := ws.ResolveDefaultBranch(context.Background(), repo, ""); err != nil {
		t.Fatalf("refresh resolve: %v", err)
	}
	refs, err := ws.resolveWorktreeRefsWithBudget(context.Background(), repo, "ao/work", "")
	if err != nil {
		t.Fatalf("worktree refs: %v", err)
	}
	if refs.baseRef != "refs/remotes/origin/main" {
		t.Fatalf("worktree base ref = %q, want origin/main", refs.baseRef)
	}
	ws.waitForHeadRefreshes()
	if lsRemote, fetches := origin.counts(); lsRemote != 1 || fetches != 1 {
		t.Fatalf("refresh then worktree creation ran ls-remote %d and fetch %d times, want one background lookup and one synchronous fetch", lsRemote, fetches)
	}
}

func TestBackgroundLookupFetchesARenamedDefault(t *testing.T) {
	// The remote now names main, which this clone has never fetched.
	origin := &fakeOrigin{}
	ws, repo := newAutoDefaultWorkspace(t, origin)

	ws.refreshRemoteHeadInBackground(repo)
	ws.waitForHeadRefreshes()
	if lsRemote, fetches := origin.counts(); lsRemote != 1 || fetches != 1 {
		t.Fatalf("lookup ran ls-remote %d and fetch %d times, want the new branch fetched once", lsRemote, fetches)
	}
	got, err := ws.ResolveDefaultBranch(context.Background(), repo, "")
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if got.BaseRef != "refs/remotes/origin/main" || got.Fetched {
		t.Fatalf("resolve = %#v, want the cached new default", got)
	}
}

func TestConcurrentStartsLaunchOneBackgroundLookup(t *testing.T) {
	origin := &fakeOrigin{cached: true, present: true}
	ws, repo := newAutoDefaultWorkspace(t, origin)

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ws.refreshRemoteHeadInBackground(repo)
		}()
	}
	wg.Wait()
	ws.waitForHeadRefreshes()
	if lsRemote, _ := origin.counts(); lsRemote != 1 {
		t.Fatalf("eight concurrent starts ran ls-remote %d times, want one lookup per window", lsRemote)
	}
}

func TestBackgroundLookupFetchesARenamedDefaultWithAnOldRef(t *testing.T) {
	// The cached HEAD still names main; the remote now names develop, and an
	// origin/develop ref from long ago is still present locally.
	origin := &fakeOrigin{cached: true, present: true, advertised: "develop"}
	ws, repo := newAutoDefaultWorkspace(t, origin)

	ws.refreshRemoteHeadInBackground(repo)
	ws.waitForHeadRefreshes()
	if lsRemote, fetches := origin.counts(); lsRemote != 1 || fetches != 1 {
		t.Fatalf("lookup ran ls-remote %d and fetch %d times, want the renamed default fetched before it is cached", lsRemote, fetches)
	}
}

func TestReadDefaultBranchFileUsesOnlyCommittedRules(t *testing.T) {
	ws, git, repo, dir := newOrphanTestWorkspace(t)
	// Automatic default resolution refreshes origin/HEAD in the background.
	t.Cleanup(ws.waitForHeadRefreshes)
	ctx := context.Background()
	const path = "guide/colors.md"
	const trusted = "Format color labels in lowercase.\n"
	write := func(root, name, body string) {
		t.Helper()
		full := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(repo, path, trusted)
	runGit(t, git, repo, "add", "--", path)
	blob := gitOutput(t, git, repo, "rev-parse", ":"+path)
	runGit(t, git, repo, "update-index", "--add", "--cacheinfo", "120000,"+blob+",guide/link.md")
	runGit(t, git, repo, "update-index", "--add", "--cacheinfo", "160000,"+blob+",guide/module")
	runGit(t, git, repo, "commit", "-m", "Add reviewer rules")
	runGit(t, git, repo, "push", "origin", "main")
	runGit(t, git, repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
	baseSHA := gitOutput(t, git, repo, "rev-parse", "HEAD")
	worker := filepath.Join(dir, "worker")
	runGit(t, git, repo, "worktree", "add", "-b", "change-colors", worker, baseSHA)
	write(worker, path, "Format color labels in uppercase.\n")
	write(worker, "guide/head-only.md", "A rule added in this change.\n")
	runGit(t, git, worker, "add", "--", "guide")
	runGit(t, git, worker, "commit", "-m", "Change reviewer rules in the PR")
	headSHA := gitOutput(t, git, worker, "rev-parse", "HEAD")
	runGit(t, git, repo, "remote", "add", "fork", dir)
	runGit(t, git, repo, "update-ref", "refs/remotes/fork/main", headSHA)
	runGit(t, git, repo, "symbolic-ref", "refs/remotes/fork/HEAD", "refs/remotes/fork/main")
	runGit(t, git, repo, "replace", baseSHA, headSHA)
	write(repo, path, "Uncommitted change to reviewer rules.\n")

	for _, branch := range []string{"", "main", "origin/main"} {
		got, err := ws.ReadDefaultBranchFile(ctx, repo, branch, path, 1024)
		if err != nil || got != trusted {
			t.Errorf("ReadDefaultBranchFile(%q) = %q, %v; want committed rules", branch, got, err)
		}
	}
	for _, path := range []string{"guide/head-only.md", "guide/link.md", "guide/module", "guide/module/rules.md", "guide", "../outside.md", "/outside.md", `\outside.md`} {
		if body, err := ws.ReadDefaultBranchFile(ctx, repo, "main", path, 1024); err == nil {
			t.Errorf("ReadDefaultBranchFile(%q) returned %q; want an error", path, body)
		}
	}
	ws.waitForHeadRefreshes()
	runGit(t, git, repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
	if got, err := ws.ReadDefaultBranchFile(ctx, repo, "", path, 1024); err != nil || got != trusted {
		t.Errorf("ReadDefaultBranchFile without origin/HEAD = %q, %v; want committed rules", got, err)
	}
	ws.waitForHeadRefreshes()
	runGit(t, git, repo, "update-ref", "-d", "refs/remotes/origin/main")
	if got, err := ws.ReadDefaultBranchFile(ctx, repo, "main", path, 1024); err != nil || got != trusted {
		t.Errorf("ReadDefaultBranchFile local fallback = %q, %v; want committed rules", got, err)
	}
	if body, err := ws.ReadDefaultBranchFile(ctx, repo, "origin/main", path, 1024); err == nil {
		t.Errorf("ReadDefaultBranchFile(origin/main) without remote ref returned %q; want an error", body)
	}
}

func TestReadDefaultBranchFileRejectsOversizedFileBeforeReading(t *testing.T) {
	ws, git, repo, _ := newOrphanTestWorkspace(t)
	t.Cleanup(ws.waitForHeadRefreshes)
	ctx := context.Background()
	const path = "rules.md"
	body := strings.Repeat("r", 64)
	if err := os.WriteFile(filepath.Join(repo, path), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(t, git, repo, "add", "--", path)
	runGit(t, git, repo, "commit", "-m", "Add rules")
	runGit(t, git, repo, "push", "origin", "main")
	runGit(t, git, repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")

	if got, err := ws.ReadDefaultBranchFile(ctx, repo, "main", path, 64); err != nil || got != body {
		t.Fatalf("ReadDefaultBranchFile at the limit = %q, %v; want the file", got, err)
	}
	got, err := ws.ReadDefaultBranchFile(ctx, repo, "main", path, 63)
	if err == nil || !strings.Contains(err.Error(), "over the 63-byte limit") {
		t.Fatalf("ReadDefaultBranchFile over the limit = %q, %v; want a size error", got, err)
	}
	if _, err := ws.ReadDefaultBranchFile(ctx, repo, "main", path, 0); err == nil {
		t.Fatal("ReadDefaultBranchFile with maxBytes 0 succeeded; want an error")
	}
}

func TestErrorOriginStack(t *testing.T) {
	_, err := New(Options{})
	for _, sentinel := range []error{ErrUnsafePath, ErrPreservedConflict, ErrBranchCheckedOutElsewhere, ErrBranchNotFetched, ErrBranchInvalid, ErrDefaultBranchUnresolved, ErrWorktreeLocked, ErrPathOccupied} {
		errorstest.RequireStackless(t, sentinel)
	}
	errorstest.RequireOriginStack(t, err, "adapters/workspace/gitworktree")
}
