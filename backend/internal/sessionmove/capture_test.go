package sessionmove

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func TestCaptureRefusesUnsafeStates(t *testing.T) {
	// conflict makes feat/x and branch other both change README.md.
	conflict := func(t *testing.T, f fixture) {
		g(t, f.src, "switch", "-q", "-c", "other", "main")
		writeFile(t, filepath.Join(f.src, "README.md"), "other\n", 0o644)
		g(t, f.src, "commit", "-q", "-am", "other")
		g(t, f.src, "switch", "-q", "feat/x")
		writeFile(t, filepath.Join(f.src, "README.md"), "mine\n", 0o644)
		g(t, f.src, "commit", "-q", "-am", "mine")
	}
	cases := []struct {
		name  string
		setup func(t *testing.T, f fixture)
		want  error
	}{
		{"merge in progress", func(t *testing.T, f fixture) {
			conflict(t, f)
			_, _ = gitTry(f.src, "merge", "-q", "other")
		}, ErrOperationInProgress},
		{"rebase in progress", func(t *testing.T, f fixture) {
			conflict(t, f)
			_, _ = gitTry(f.src, "rebase", "-q", "other")
		}, ErrOperationInProgress},
		{"conflict left by stash pop", func(t *testing.T, f fixture) {
			writeFile(t, filepath.Join(f.src, "README.md"), "stashed\n", 0o644)
			g(t, f.src, "stash", "-q")
			writeFile(t, filepath.Join(f.src, "README.md"), "committed\n", 0o644)
			g(t, f.src, "commit", "-q", "-am", "committed")
			_, _ = gitTry(f.src, "stash", "pop", "-q")
			if _, err := gitTry(f.src, "rev-parse", "-q", "--verify", "MERGE_HEAD"); err == nil {
				t.Fatal("stash pop should not leave MERGE_HEAD")
			}
		}, ErrOperationInProgress},
		{"detached HEAD", func(t *testing.T, f fixture) {
			g(t, f.src, "switch", "-q", "--detach")
		}, ErrDetachedHead},
		{"no commits", func(t *testing.T, f fixture) {
			if err := os.RemoveAll(f.src); err != nil {
				t.Fatal(err)
			}
			g(t, f.tmp, "init", "-q", f.src)
			writeFile(t, filepath.Join(f.src, "x"), "x\n", 0o644)
		}, ErrNoCommits},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			tc.setup(t, f)
			_, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
			if !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
		})
	}
}

func TestCaptureSubmodules(t *testing.T) {
	f := newFixture(t)
	sub := filepath.Join(f.tmp, "sub.git")
	g(t, f.tmp, "init", "-q", "--bare", sub)
	seed := filepath.Join(f.tmp, "sub-seed")
	g(t, f.tmp, "init", "-q", seed)
	writeFile(t, filepath.Join(seed, "lib.txt"), "v1\n", 0o644)
	g(t, seed, "add", "-A")
	g(t, seed, "commit", "-q", "-m", "v1")
	g(t, seed, "push", "-q", sub, "main")
	g(t, f.src, "submodule", "add", "-q", sub, "vendor/lib")
	g(t, f.src, "commit", "-q", "-m", "add submodule")
	lib := filepath.Join(f.src, "vendor/lib")

	writeFile(t, filepath.Join(lib, "lib.txt"), "edited\n", 0o644)
	if _, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src}); !errors.Is(err, ErrDirtySubmodule) {
		t.Fatalf("edited file in submodule: err = %v", err)
	}
	g(t, lib, "checkout", "-q", "lib.txt")
	writeFile(t, filepath.Join(lib, "untracked.txt"), "new\n", 0o644)
	if _, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src}); !errors.Is(err, ErrDirtySubmodule) {
		t.Fatalf("untracked file in submodule: err = %v", err)
	}
	g(t, lib, "add", "untracked.txt")
	g(t, lib, "commit", "-q", "-m", "v2")
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Submodules) != 1 || c.Submodules[0] != "vendor/lib" {
		t.Fatalf("moved submodules = %v", c.Submodules)
	}
	if len(c.Changes) != 1 || c.Changes[0].Path != "vendor/lib" || c.Changes[0].Size != 0 {
		t.Fatalf("changes = %+v", c.Changes)
	}
}

// A push sends only this repository, so a submodule commit its remote lacks
// would leave the target with a submodule it cannot check out.
func TestCheckPushRefusesAnUnpublishedSubmoduleCommit(t *testing.T) {
	// Git quotes a non-ASCII path unless asked not to.
	for _, path := range []string{"vendor/lib", "vendor/café"} {
		t.Run(path, func(t *testing.T) { checkUnpublishedSubmodule(t, path, false) })
	}
	t.Run("temporary", func(t *testing.T) { checkUnpublishedSubmodule(t, "vendor/lib", true) })
}

func checkUnpublishedSubmodule(t *testing.T, path string, temporary bool) {
	f := newFixture(t)
	sub := filepath.Join(f.tmp, "sub.git")
	g(t, f.tmp, "init", "-q", "--bare", sub)
	seed := filepath.Join(f.tmp, "sub-seed")
	g(t, f.tmp, "init", "-q", seed)
	writeFile(t, filepath.Join(seed, "lib.txt"), "v1\n", 0o644)
	g(t, seed, "add", "-A")
	g(t, seed, "commit", "-q", "-m", "v1")
	g(t, seed, "push", "-q", sub, "main")
	g(t, f.src, "submodule", "add", "-q", sub, path)
	g(t, f.src, "commit", "-q", "-m", "add submodule")
	g(t, f.src, "push", "-q", "origin", "feat/x")
	lib := filepath.Join(f.src, path)
	writeFile(t, filepath.Join(lib, "lib.txt"), "v2\n", 0o644)
	g(t, lib, "commit", "-q", "-am", "v2")

	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src, Temporary: temporary})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Discard()
	if err := CheckPush(t.Context(), f.src, c, GitHubFileLimit); !errors.Is(err, ErrSubmoduleUnpushed) || !strings.Contains(err.Error(), path) {
		t.Fatalf("unpublished submodule commit: err = %v", err)
	}
	g(t, lib, "push", "-q", "origin", "HEAD:main")
	if err := CheckPush(t.Context(), f.src, c, GitHubFileLimit); err != nil {
		t.Fatalf("published submodule commit: err = %v", err)
	}
}

// A copy of an empty index would capture the files a sparse checkout leaves
// off disk as deletions. Starting from the real index keeps them.
func TestCaptureSparseCheckout(t *testing.T) {
	f := newFixture(t)
	g(t, f.src, "sparse-checkout", "set", "--cone", "src")
	if _, err := os.Stat(filepath.Join(f.src, "docs/old.md")); !os.IsNotExist(err) {
		t.Fatalf("docs/old.md should be outside the sparse checkout: %v", err)
	}
	writeFile(t, filepath.Join(f.src, "src/b.go"), "package b // sparse\n", 0o644)
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Changes) != 1 || c.Changes[0].Path != "src/b.go" || c.Changes[0].Status != 'M' {
		t.Fatalf("changes = %+v, want only src/b.go", c.Changes)
	}
	if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); err != nil {
		t.Fatal(err)
	}
	if got := g(t, f.src, "status", "--porcelain"); got != "" {
		t.Fatalf("status after push:\n%s", got)
	}
	if got := g(t, f.src, "ls-files", "-t", "docs/old.md"); got != "S docs/old.md" {
		t.Fatalf("sparse entry after push = %q", got)
	}
}

// commit-tree ignores commit.gpgSign, unlike git commit, so a signing setup
// that needs a key or a prompt cannot block or fail a move.
func TestCaptureWithoutIdentityAndWithSigningOn(t *testing.T) {
	f := newFixture(t)
	empty := filepath.Join(f.tmp, "empty-gitconfig")
	writeFile(t, empty, "", 0o644)
	t.Setenv("GIT_CONFIG_GLOBAL", empty)
	g(t, f.src, "config", "user.useConfigOnly", "true")
	g(t, f.src, "config", "commit.gpgSign", "true")
	g(t, f.src, "config", "gpg.program", "false")
	writeFile(t, filepath.Join(f.src, "README.md"), "edited\n", 0o644)
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if got := g(t, f.src, "log", "-1", "--format=%an <%ae> %G?", c.Commit); got != "AO <ao@localhost> N" {
		t.Fatalf("author and signature = %q", got)
	}
}

// LFS objects would stay behind, since the push runs without the LFS hook,
// whether the pointer is in the WIP commit or a commit origin lacks.
func TestPushRefusesLFSPointers(t *testing.T) {
	for _, committed := range []bool{false, true} {
		f := newFixture(t)
		writeFile(t, filepath.Join(f.src, ".gitattributes"), "*.psd filter=lfs diff=lfs merge=lfs -text\n", 0o644)
		pointer := lfsPointerPrefix + "\noid sha256:" + strings.Repeat("ab", 32) + "\nsize 48213\n"
		writeFile(t, filepath.Join(f.src, "art/design.psd"), pointer, 0o644)
		if committed {
			g(t, f.src, "add", "-A")
			g(t, f.src, "commit", "-q", "-m", "design")
		}
		c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
		if err != nil {
			t.Fatal(err)
		}
		if committed != (c.Commit == "") {
			t.Fatalf("committed=%v: capture commit %q", committed, c.Commit)
		}
		if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); !errors.Is(err, ErrLFSObjects) || !strings.Contains(err.Error(), "art/design.psd") {
			t.Fatalf("committed=%v: push err = %v, want ErrLFSObjects naming art/design.psd", committed, err)
		}
		if got := g(t, f.origin, "rev-parse", "refs/heads/feat/x"); got != f.c1 {
			t.Fatalf("committed=%v: refused push still changed origin", committed)
		}
	}
}

func TestCaptureExcludeKeepsStagedChangesBehind(t *testing.T) {
	f := newFixture(t)
	writeFile(t, filepath.Join(f.src, "README.md"), "staged secret\n", 0o644)
	g(t, f.src, "add", "README.md")
	writeFile(t, filepath.Join(f.src, "big/data.bin"), randomBytes(t, 1<<20), 0o644)
	writeFile(t, filepath.Join(f.src, "src/b.go"), "package b // moves\n", 0o644)
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src, Exclude: []string{"README.md", "big"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Changes) != 1 || c.Changes[0].Path != "src/b.go" {
		t.Fatalf("changes = %+v, want only src/b.go", c.Changes)
	}
}

// AO sessions run in linked worktrees, whose index and MERGE_HEAD live under
// .git/worktrees/<name>, not in the main checkout.
func TestCaptureInLinkedWorktree(t *testing.T) {
	f := newFixture(t)
	session := filepath.Join(f.tmp, "session")
	g(t, f.src, "worktree", "add", "-q", "-b", "ao/session-1", session)
	writeFile(t, filepath.Join(session, "src/b.go"), "package b // session\n", 0o644)
	writeFile(t, filepath.Join(session, "new.txt"), "new\n", 0o644)
	before := stateOf(t, session)
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: session})
	if err != nil {
		t.Fatal(err)
	}
	if c.Branch != "ao/session-1" || c.Base != f.c2 || len(c.Changes) != 2 {
		t.Fatalf("capture = %+v", c)
	}
	if after := stateOf(t, session); after != before {
		t.Fatalf("capture changed the linked worktree:\nbefore %+v\nafter  %+v", before, after)
	}

	// A merge stopped in the main checkout does not block the session.
	g(t, f.src, "switch", "-q", "-c", "other", "main")
	writeFile(t, filepath.Join(f.src, "src/c.go"), "package c // other\n", 0o644)
	g(t, f.src, "add", "src/c.go")
	g(t, f.src, "commit", "-q", "-m", "other")
	g(t, f.src, "switch", "-q", "feat/x")
	writeFile(t, filepath.Join(f.src, "src/c.go"), "package c // mine\n", 0o644)
	g(t, f.src, "commit", "-q", "-am", "mine")
	_, _ = gitTry(f.src, "merge", "-q", "other")
	if _, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src}); !errors.Is(err, ErrOperationInProgress) {
		t.Fatalf("main checkout: err = %v, want ErrOperationInProgress", err)
	}
	if _, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: session}); err != nil {
		t.Fatalf("session blocked by the main checkout's merge: %v", err)
	}
}

// A retry after a push origin took but this side could not confirm must push
// the same commit, so the capture does not depend on the clock.
func TestCaptureIsRepeatable(t *testing.T) {
	f := newFixture(t)
	writeFile(t, filepath.Join(f.src, "README.md"), "edited\n", 0o644)
	var commits []string
	for _, now := range []string{"1700000000 +0000", "1800000000 +0000"} {
		t.Setenv("GIT_AUTHOR_DATE", now)
		t.Setenv("GIT_COMMITTER_DATE", now)
		c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
		if err != nil {
			t.Fatal(err)
		}
		commits = append(commits, c.Commit)
	}
	if commits[0] == "" || commits[0] != commits[1] {
		t.Fatalf("captures = %v, want one commit twice", commits)
	}
}

// CaptureSpace covers what a capture stores: each changed or new file once, and nothing the move leaves behind.
func TestCaptureSpaceCountsWhatWouldBeStored(t *testing.T) {
	f := newFixture(t)
	opts := CaptureOptions{Worktree: f.src, Exclude: []string{"linked"}}
	before, err := CaptureSpace(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	const size = 300_000
	writeFile(t, filepath.Join(f.src, "README.md"), strings.Repeat("a", size), 0o644)
	writeFile(t, filepath.Join(f.src, "new file"), strings.Repeat("b", size), 0o644)
	writeFile(t, filepath.Join(f.src, "linked"), strings.Repeat("c", size), 0o644)
	writeFile(t, filepath.Join(f.src, ".git", "info", "exclude"), "ignored\n", 0o644)
	writeFile(t, filepath.Join(f.src, "ignored"), strings.Repeat("d", size), 0o644)
	after, err := CaptureSpace(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := after.RepoBytes-before.RepoBytes, uint64(2*(size+fileOverhead+indexEntry)+len("README.md")+len("new file")); got != want {
		t.Fatalf("two files need %d more bytes, want %d", got, want)
	}
	for i := range 300 {
		writeFile(t, filepath.Join(f.src, "many", strings.Repeat("n", 60)+strconv.Itoa(i)), "", 0o644)
	}
	many, err := CaptureSpace(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	g(t, f.src, "add", "-A")
	index, err := os.Stat(filepath.Join(f.src, ".git", "index"))
	if err != nil {
		t.Fatal(err)
	}
	if many.TempBytes < 2*uint64(index.Size()) {
		t.Fatalf("temporary space = %d, want room for the index of %d bytes twice", many.TempBytes, index.Size())
	}
	if before.TempBytes == 0 || after.Repo != filepath.Join(f.src, ".git") {
		t.Fatalf("space = %+v", after)
	}
}

func TestTemporaryCaptureLeavesNothing(t *testing.T) {
	f := newFixture(t)
	session := filepath.Join(filepath.Dir(f.src), "a: session")
	g(t, f.src, "worktree", "add", "-q", "-b", "feat/session", session)
	g(t, session, "push", "-q", "origin", "feat/session")
	writeFile(t, filepath.Join(session, "a.txt"), "new work\n", 0o644)
	stored := func() string {
		t.Helper()
		out, err := exec.Command("find", filepath.Join(f.src, ".git", "objects")).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return string(out)
	}
	before := stored()

	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: session, Temporary: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Changes) != 1 || c.Changes[0].Path != "a.txt" || c.Changes[0].Size != 9 {
		t.Fatalf("changes = %+v", c.Changes)
	}
	var tooBig *FileTooLargeError
	if err := CheckPush(t.Context(), session, c, 5); !errors.As(err, &tooBig) {
		t.Fatalf("check = %v, want the captured file seen as too large", err)
	}
	if err := CheckPushAccess(t.Context(), session, c); err != nil {
		t.Fatal(err)
	}
	c.Discard()
	if got := stored(); got != before {
		t.Fatalf("objects after a discarded capture:\n%s\nwant\n%s", got, before)
	}

	g(t, session, "init", "-q", "z-empty-repo")
	if _, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: session, Temporary: true}); err == nil {
		t.Fatal("captured a nested repository without commits")
	}
	if got := stored(); got != before {
		t.Fatalf("objects after a failed capture:\n%s\nwant\n%s", got, before)
	}
}

func TestStoredPathsAreFilesGitAlreadyHas(t *testing.T) {
	f := newFixture(t)
	writeFile(t, filepath.Join(f.src, "kept file"), "kept\n", 0o644)
	if _, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src}); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(f.src, "new\nfile"), "new\n", 0o644)
	writeFile(t, filepath.Join(f.src, "other"), "other\n", 0o644)
	got, err := StoredPaths(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil || !slices.Equal(got, []string{"kept file"}) {
		t.Fatalf("stored = %q, %v", got, err)
	}
}
