package sessionmove

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/gitrun"
)

func TestMoveToCloudAndBack(t *testing.T) {
	f := newFixture(t)
	exclude := makeDirty(t, f)
	want := expectedTarget(t, f)
	before := stateOf(t, f.src)

	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src, Exclude: exclude})
	if err != nil {
		t.Fatal(err)
	}
	if after := stateOf(t, f.src); after != before {
		t.Fatalf("capture changed the source worktree:\nbefore %+v\nafter  %+v", before, after)
	}
	if c.Branch != "feat/x" || c.Base != f.c2 || c.Commit == "" {
		t.Fatalf("capture = %+v", c)
	}
	if got := g(t, f.src, "log", "-1", "--format=%s", c.Commit); got != WIPCommitSubject {
		t.Fatalf("message = %q", got)
	}
	status := map[string]byte{}
	untracked := map[string]bool{}
	for _, ch := range c.Changes {
		status[ch.Path] = ch.Status
		if ch.Untracked {
			untracked[ch.Path] = true
		}
		if ch.Path == "assets/logo.bin" && ch.Size != 64<<10 {
			t.Fatalf("logo.bin size = %d", ch.Size)
		}
	}
	wantStatus := map[string]byte{
		"README.md": 'M', "src/b.go": 'M', "src/c.go": 'M', "docs/old.md": 'D', "src/a.go": 'D',
		"src/a2.go": 'A', "notes/new.txt": 'A', "assets/logo.bin": 'A', "link.txt": 'A',
	}
	if len(status) != len(wantStatus) {
		t.Fatalf("changes = %v, want %v", status, wantStatus)
	}
	for p, s := range wantStatus {
		if status[p] != s {
			t.Fatalf("%s status = %q, want %q (all: %v)", p, status[p], s, status)
		}
	}
	// src/a2.go was added with git mv, so only the files git never tracked are marked.
	if want := map[string]bool{"notes/new.txt": true, "assets/logo.bin": true, "link.txt": true}; len(untracked) != len(want) ||
		!untracked["notes/new.txt"] || !untracked["assets/logo.bin"] || !untracked["link.txt"] {
		t.Fatalf("untracked = %v, want %v", untracked, want)
	}

	// Settling keeps a version of a file that is only staged; here it is the file's own.
	g(t, f.src, "add", "src/b.go")
	pushAndSettle(t, f.src, c)
	if got := g(t, f.origin, "rev-parse", "refs/heads/feat/x"); got != c.Commit {
		t.Fatalf("origin feat/x = %s, want %s", got, c.Commit)
	}
	// The source now matches origin: the branch is at the WIP commit and only
	// the excluded symlink is left over.
	if got := g(t, f.src, "rev-parse", "HEAD"); got != c.Commit {
		t.Fatalf("source HEAD = %s, want %s", got, c.Commit)
	}
	if got := g(t, f.src, "status", "--porcelain"); got != "?? config.local" {
		t.Fatalf("source status after push:\n%s", got)
	}
	if got := g(t, f.src, "ls-files", "-t", "config.yml"); got != "S config.yml" {
		t.Fatalf("skip-worktree lost: %q", got)
	}
	if data, _ := os.ReadFile(filepath.Join(f.src, "config.yml")); string(data) != "env: local-dev\n" {
		t.Fatalf("local config.yml changed: %q", data)
	}

	// What the Cloud worker does: a shallow clone of every branch, then
	// checkout --no-track -B <branch> origin/<branch>.
	cloud := filepath.Join(f.tmp, "cloud")
	g(t, f.tmp, "clone", "-q", "--depth=1", "--no-single-branch", "file://"+f.origin, cloud)
	g(t, cloud, "checkout", "-q", "--no-track", "-B", "feat/x", "origin/feat/x")
	assertSameFiles(t, files(t, cloud), want)

	// Back on a machine whose clone only has main: Cloud pushed the branch,
	// and the import fetches and places it.
	dst := filepath.Join(f.tmp, "dst")
	g(t, f.tmp, "clone", "-q", "--single-branch", "--branch", "main", "file://"+f.origin, dst)
	if err := ImportBranch(t.Context(), "m-1", dst, "feat/x", c.Commit, noRecord); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(f.tmp, "dst-session")
	g(t, dst, "worktree", "add", "-q", checkout, "feat/x")
	assertSameFiles(t, files(t, checkout), want)
}

func TestCleanWorktreePushesCommitsOnly(t *testing.T) {
	f := newFixture(t)
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if c.Commit != "" || c.Tip() != f.c2 || len(c.Changes) != 0 {
		t.Fatalf("clean capture = %+v", c)
	}
	if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); err != nil {
		t.Fatal(err)
	}
	if got := g(t, f.origin, "rev-parse", "refs/heads/feat/x"); got != f.c2 {
		t.Fatalf("origin feat/x = %s, want c2 %s", got, f.c2)
	}
	if got := g(t, f.src, "rev-parse", "HEAD"); got != f.c2 {
		t.Fatalf("a clean push moved the source to %s", got)
	}
}

func TestImportBranchPlacesSafely(t *testing.T) {
	f := newFixture(t)
	writeFile(t, filepath.Join(f.src, "README.md"), "edited\n", 0o644)
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); err != nil {
		t.Fatal(err)
	}
	clone := func(name string) string {
		dst := filepath.Join(f.tmp, name)
		g(t, f.tmp, "clone", "-q", "file://"+f.origin, dst)
		return dst
	}

	t.Run("fast-forwards an older copy", func(t *testing.T) {
		dst := clone("ff")
		g(t, dst, "branch", "feat/x", f.c1)
		if err := ImportBranch(t.Context(), "m-1", dst, "feat/x", c.Commit, noRecord); err != nil {
			t.Fatal(err)
		}
		if got := g(t, dst, "rev-parse", "feat/x"); got != c.Commit {
			t.Fatalf("feat/x = %s, want %s", got, c.Commit)
		}
	})
	t.Run("goes back where it was, unless it is in use", func(t *testing.T) {
		dst := clone("undone")
		place := func() string {
			recorded := "nothing"
			err := ImportBranch(t.Context(), "m-1", dst, "feat/x", c.Commit, func(was string) error {
				if at, _ := gitTry(dst, "rev-parse", "-q", "--verify", "refs/heads/feat/x"); at != was {
					t.Fatalf("recorded %q with the branch at %q", was, at)
				}
				recorded = was
				return nil
			})
			if err != nil || recorded == "nothing" {
				t.Fatalf("placed with %q recorded: %v", recorded, err)
			}
			return recorded
		}
		undo := func(repo, moveID, was string) error {
			_, err := UnplaceBranch(t.Context(), domain.MovePlacement{MoveID: moveID, Repo: repo, Branch: "feat/x", Tip: c.Commit, Was: was})
			return err
		}
		stays := func(repo, moveID, was, why string) {
			t.Helper()
			if err := undo(repo, moveID, was); err != nil {
				t.Fatal(err)
			}
			if got := g(t, repo, "rev-parse", "feat/x"); got != c.Commit {
				t.Fatalf("%s went to %s", why, got)
			}
		}
		if err := undo(dst, "m-1", place()); err != nil {
			t.Fatal(err)
		}
		if got, err := gitTry(dst, "rev-parse", "-q", "--verify", "refs/heads/feat/x"); err == nil {
			t.Fatalf("a branch the import made is still at %s", got)
		}
		g(t, dst, "branch", "feat/x", f.c1)
		was := place()
		g(t, dst, "reflog", "expire", "--expire=now", "--all")
		if err := undo(dst, "m-1", was); err != nil {
			t.Fatal(err)
		}
		if got := g(t, dst, "rev-parse", "feat/x"); got != f.c1 {
			t.Fatalf("feat/x = %s, want %s back, also with its reflog expired", got, f.c1)
		}
		other := clone("another repository at its path")
		g(t, other, "branch", "feat/x", c.Commit)
		stays(other, "m-1", f.c1, "a branch no import placed")
		g(t, other, "branch", "-f", "feat/x", f.c1)
		if err := PlaceBranch(t.Context(), "m-2", other, "feat/x", c.Commit, noRecord); err != nil {
			t.Fatal(err)
		}
		stays(other, "m-1", "", "a branch another import placed")
		g(t, other, "reflog", "expire", "--expire=now", "--all")
		stays(other, "m-1", "", "a branch another import placed, its reflog expired,")
		was = place()
		g(t, dst, "branch", "-f", "feat/x", f.c1)
		g(t, dst, "branch", "-f", "feat/x", c.Commit)
		stays(dst, "m-1", was, "a branch someone put there again")
		g(t, dst, "branch", "-f", "feat/x", f.c1)
		was = place()
		g(t, dst, "switch", "-q", "feat/x")
		if err := undo(dst, "m-1", was); !errors.Is(err, ErrBranchCheckedOut) {
			t.Fatalf("a branch in use: err = %v, want ErrBranchCheckedOut", err)
		}
	})
	t.Run("refuses a diverged branch", func(t *testing.T) {
		dst := clone("diverged")
		g(t, dst, "switch", "-q", "-c", "feat/x", f.c1)
		writeFile(t, filepath.Join(dst, "README.md"), "theirs\n", 0o644)
		g(t, dst, "commit", "-q", "-am", "theirs")
		theirs := g(t, dst, "rev-parse", "HEAD")
		g(t, dst, "switch", "-q", "main")
		if err := ImportBranch(t.Context(), "m-1", dst, "feat/x", c.Commit, noRecord); !errors.Is(err, ErrDiverged) {
			t.Fatalf("err = %v, want ErrDiverged", err)
		}
		if got := g(t, dst, "rev-parse", "feat/x"); got != theirs {
			t.Fatal("refused import still moved the branch")
		}
	})
	t.Run("refuses a checked-out branch", func(t *testing.T) {
		dst := clone("checked-out")
		g(t, dst, "switch", "-q", "-c", "feat/x", f.c1)
		if err := ImportBranch(t.Context(), "m-1", dst, "feat/x", c.Commit, noRecord); !errors.Is(err, ErrBranchCheckedOut) {
			t.Fatalf("err = %v, want ErrBranchCheckedOut", err)
		}
	})
	t.Run("refuses a commit origin does not have", func(t *testing.T) {
		dst := clone("missing")
		writeFile(t, filepath.Join(f.src, "local.txt"), "never pushed\n", 0o644)
		g(t, f.src, "add", "local.txt")
		g(t, f.src, "commit", "-q", "-m", "local only")
		if err := ImportBranch(t.Context(), "m-1", dst, "feat/x", g(t, f.src, "rev-parse", "HEAD"), noRecord); !errors.Is(err, ErrMissingCommit) {
			t.Fatalf("err = %v, want ErrMissingCommit", err)
		}
	})
}

// A move that ends after its push leaves the source as it was, and origin ahead
// by its work. The next one must take the work as it is by then, and never
// someone else's commit for its own.
func TestNextMoveFollowsTheWorkAnEndedOnePushed(t *testing.T) {
	for name, tc := range map[string]struct {
		meanwhile func(t *testing.T, f fixture)
		want      error
	}{
		"nothing changed": {meanwhile: func(*testing.T, fixture) {}},
		"changed again": {meanwhile: func(t *testing.T, f fixture) {
			writeFile(t, filepath.Join(f.src, "notes/more.txt"), "more\n", 0o644)
		}},
		"committed here": {meanwhile: func(t *testing.T, f fixture) {
			g(t, f.src, "add", "-A")
			g(t, f.src, "commit", "-q", "-m", "mine")
		}},
		"thrown away": {meanwhile: func(t *testing.T, f fixture) {
			g(t, f.src, "checkout", "-q", "--", ".")
			g(t, f.src, "clean", "-fdq")
		}},
		"someone else pushed": {want: ErrRemoteAhead, meanwhile: func(t *testing.T, f fixture) {
			other := filepath.Join(f.tmp, "other")
			g(t, f.tmp, "clone", "-q", "--branch", "feat/x", f.origin, other)
			writeFile(t, filepath.Join(other, "README.md"), "someone else\n", 0o644)
			g(t, other, "commit", "-q", "-am", "someone else")
			g(t, other, "push", "-q", "origin", "feat/x")
		}},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			writeFile(t, filepath.Join(f.src, "README.md"), "edited\n", 0o644)
			writeFile(t, filepath.Join(f.src, "notes/new.txt"), "new notes\n", 0o644)
			first, err := CaptureForPush(t.Context(), CaptureOptions{Worktree: f.src})
			if err != nil {
				t.Fatal(err)
			}
			if err := PushBranch(t.Context(), f.src, first, GitHubFileLimit); err != nil {
				t.Fatal(err)
			}
			tc.meanwhile(t, f)
			base := g(t, f.src, "rev-parse", "HEAD")
			next, err := CaptureForPush(t.Context(), CaptureOptions{Worktree: f.src})
			if err != nil {
				t.Fatal(err)
			}
			if tc.want != nil {
				if err := PushBranch(t.Context(), f.src, next, GitHubFileLimit); !errors.Is(err, tc.want) {
					t.Fatalf("push = %v, want %v", err, tc.want)
				}
				return
			}
			pushAndSettle(t, f.src, next)
			if left := g(t, f.src, "status", "--porcelain") + g(t, f.src, "for-each-ref", "refs/ao/"); left != "" {
				t.Fatalf("the source is not settled: %s", left)
			}
			cloud := filepath.Join(f.tmp, "cloud")
			g(t, f.tmp, "clone", "-q", "--branch", "feat/x", f.origin, cloud)
			assertSameFiles(t, files(t, cloud), files(t, f.src))
			for _, commit := range []string{base, first.Commit} {
				if _, err := gitTry(cloud, "merge-base", "--is-ancestor", commit, "HEAD"); err != nil {
					t.Fatalf("the branch lost %s: %v", commit, err)
				}
			}
		})
	}
}

func TestCheckImportBranch(t *testing.T) {
	f := newFixture(t)
	// src has feat/x checked out.
	if err := CheckImportBranch(t.Context(), f.src, "feat/x"); !errors.Is(err, ErrBranchCheckedOut) {
		t.Fatalf("checked out: err = %v, want ErrBranchCheckedOut", err)
	}
	repo := filepath.Join(f.tmp, "here")
	g(t, f.tmp, "clone", "-q", f.origin, repo)
	if err := CheckImportBranch(t.Context(), repo, "feat/x"); err != nil {
		t.Fatalf("no branch here: err = %v", err)
	}
	g(t, repo, "branch", "-q", "feat/x", "origin/feat/x")
	if err := CheckImportBranch(t.Context(), repo, "feat/x"); err != nil {
		t.Fatalf("same as origin: err = %v", err)
	}
	g(t, repo, "switch", "-q", "feat/x")
	writeFile(t, filepath.Join(repo, "local.txt"), "here\n", 0o644)
	g(t, repo, "add", "local.txt")
	g(t, repo, "commit", "-q", "-m", "only here")
	g(t, repo, "switch", "-q", "main")
	if err := CheckImportBranch(t.Context(), repo, "feat/x"); !errors.Is(err, ErrLocalAhead) {
		t.Fatalf("ahead of origin: err = %v, want ErrLocalAhead", err)
	}
}

func TestCheckPushAccessWritesNothing(t *testing.T) {
	f := newFixture(t)
	writeFile(t, filepath.Join(f.src, "src/b.go"), "package b // mine\n", 0o644)
	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	before := stateOf(t, f.src)
	if err := CheckPushAccess(t.Context(), f.src, c); err != nil {
		t.Fatalf("CheckPushAccess = %v, want nil", err)
	}
	if got := g(t, f.origin, "rev-parse", "refs/heads/feat/x"); got != f.c1 {
		t.Fatalf("dry run moved origin's feat/x to %s, want %s", got, f.c1)
	}
	if _, err := gitTry(f.origin, "cat-file", "-e", c.Tip()+"^{commit}"); err == nil {
		t.Fatal("dry run sent the WIP commit to origin")
	}
	if after := stateOf(t, f.src); after != before {
		t.Fatalf("dry run changed the source:\nbefore %+v\nafter  %+v", before, after)
	}
}

func TestCheckPushAccessRefusesWhenOriginIsAhead(t *testing.T) {
	f := newFixture(t)
	other := filepath.Join(f.tmp, "other")
	g(t, f.tmp, "clone", "-q", "--branch", "feat/x", f.origin, other)
	writeFile(t, filepath.Join(other, "README.md"), "someone else\n", 0o644)
	g(t, other, "commit", "-q", "-am", "someone else")
	g(t, other, "push", "-q", "origin", "feat/x")

	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckPushAccess(t.Context(), f.src, c); !errors.Is(err, ErrRemoteAhead) {
		t.Fatalf("CheckPushAccess = %v, want ErrRemoteAhead", err)
	}
}

// A loopback origin answers 401, as GitHub does for a push without credentials.
func TestCheckPushAccessRefusesMissingCredentials(t *testing.T) {
	f := newFixture(t)
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("WWW-Authenticate", `Basic realm="origin"`)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(origin.Close)
	// Only pushes go to the server; origin's branches stay readable locally.
	g(t, f.src, "remote", "set-url", "--push", "origin", origin.URL+"/acme/app.git")

	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckPushAccess(t.Context(), f.src, c); !errors.Is(err, ErrRemoteAuth) {
		t.Fatalf("CheckPushAccess = %v, want ErrRemoteAuth", err)
	}
}

// quietOrigin takes a request and never answers it; gone closes once git's HTTP helper hung up.
func quietOrigin(t *testing.T) (url string, gone <-chan struct{}) {
	t.Helper()
	release, ended := make(chan struct{}), make(chan struct{})
	origin := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
			close(ended)
		case <-release:
		}
	}))
	t.Cleanup(func() { close(release); origin.CloseClientConnections(); origin.Close() })
	return origin.URL + "/acme/app.git", ended
}

func TestCheckPushAccessGivesUpOnAnOriginThatDoesNotAnswer(t *testing.T) {
	f := newFixture(t)
	url, _ := quietOrigin(t)
	g(t, f.src, "remote", "set-url", "--push", "origin", url)
	prev := pushAccessTimeout
	pushAccessTimeout = 500 * time.Millisecond
	t.Cleanup(func() { pushAccessTimeout = prev })

	c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckPushAccess(t.Context(), f.src, c); !errors.Is(err, ErrRemoteUnreachable) {
		t.Fatalf("CheckPushAccess = %v, want ErrRemoteUnreachable", err)
	}
}

func TestFetchAndPushEndWhenOriginGoesQuiet(t *testing.T) {
	for name, call := range map[string]func(ctx context.Context, src string, c Capture) error{
		"fetch": func(ctx context.Context, src string, _ Capture) error { return FetchOrigin(ctx, src) },
		"push": func(ctx context.Context, src string, c Capture) error {
			return PushBranch(ctx, src, c, GitHubFileLimit)
		},
	} {
		for ending, tc := range map[string]struct {
			stall, request time.Duration
			want           error
		}{
			"origin stays quiet":  {stall: 500 * time.Millisecond, request: time.Minute, want: ErrRemoteStalled},
			"the request is over": {stall: time.Minute, request: 500 * time.Millisecond, want: context.DeadlineExceeded},
		} {
			t.Run(name+", "+ending, func(t *testing.T) {
				f := newFixture(t)
				c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
				if err != nil {
					t.Fatal(err)
				}
				url, gone := quietOrigin(t)
				g(t, f.src, "remote", "set-url", "origin", url)
				stall, settle := gitrun.StallLimit, gitrun.SettleLimit
				gitrun.StallLimit, gitrun.SettleLimit = tc.stall, tc.stall
				t.Cleanup(func() { gitrun.StallLimit, gitrun.SettleLimit = stall, settle })
				ctx, cancel := context.WithTimeout(t.Context(), tc.request)
				defer cancel()

				done := make(chan error, 1)
				go func() { done <- call(ctx, f.src, c) }()
				select {
				case err := <-done:
					if !errors.Is(err, tc.want) {
						t.Fatalf("%s = %v, want %v", name, err, tc.want)
					}
				case <-time.After(20 * time.Second):
					t.Fatalf("%s is still waiting", name)
				}
				select {
				case <-gone:
				case <-time.After(10 * time.Second):
					t.Fatal("git's helper still holds the connection")
				}
			})
		}
	}
}

func TestCaptureTakesAnEditGitsIndexCannotTellByTime(t *testing.T) {
	f := newFixture(t)
	file, index := filepath.Join(f.src, "README.md"), g(t, f.src, "rev-parse", "--path-format=absolute", "--git-path", "index")
	then := time.Now().Add(-time.Hour)
	at := func(path string) {
		t.Helper()
		if err := os.Chtimes(path, then, then); err != nil {
			t.Fatal(err)
		}
	}
	writeFile(t, file, "one\n", 0o644)
	at(file)
	g(t, f.src, "commit", "-q", "-am", "one")
	at(index)
	writeFile(t, file, "two\n", 0o644)
	at(file)
	c, err := CaptureForPush(t.Context(), CaptureOptions{Worktree: f.src})
	if err != nil {
		t.Fatal(err)
	}
	if c.Commit == "" || g(t, f.src, "show", c.Commit+":README.md") != "two" {
		t.Fatalf("the edit is not in the move: %+v", c)
	}
}

func TestUnplacingABranchReportsAFailedLookup(t *testing.T) {
	if _, err := UnplaceBranch(t.Context(), domain.MovePlacement{Repo: filepath.Join(t.TempDir(), "away"), Branch: "feat/x", Tip: "tip"}); err == nil {
		t.Fatal("a branch nobody could look up counts as put back")
	}
	if _, err := UnplaceBranch(t.Context(), domain.MovePlacement{Repo: newFixture(t).src, Branch: "feat/none", Tip: "tip"}); err != nil {
		t.Fatalf("a branch that is gone: %v", err)
	}
}

// The end of a move comes long after its push. What was staged or committed
// here in between is nowhere else, and work that never reached origin is no
// part of the move: either way the worktree stays as it is.
func TestSettlingKeepsWhatTheMoveDidNotTake(t *testing.T) {
	edited := func(t *testing.T) (fixture, Capture) {
		t.Helper()
		f := newFixture(t)
		writeFile(t, filepath.Join(f.src, "README.md"), "exported\n", 0o644)
		c, err := CaptureForPush(t.Context(), CaptureOptions{Worktree: f.src})
		if err != nil {
			t.Fatal(err)
		}
		if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); err != nil {
			t.Fatal(err)
		}
		return f, c
	}
	retry := func(t *testing.T, f fixture, want error) {
		t.Helper()
		writeFile(t, filepath.Join(f.src, "README.md"), "written since\n", 0o644)
		c, err := CaptureForPush(t.Context(), CaptureOptions{Worktree: f.src})
		if err != nil {
			t.Fatal(err)
		}
		if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); !errors.Is(err, want) {
			t.Fatalf("the second export = %v, want %v", err, want)
		}
	}
	unchanged := func(t *testing.T, f fixture) {
		t.Helper()
		before := stateOf(t, f.src)
		if err := SettlePushed(t.Context(), f.src); err != nil {
			t.Fatal(err)
		}
		if after := stateOf(t, f.src); after != before {
			t.Fatalf("settling changed the worktree:\nbefore %+v\nafter  %+v", before, after)
		}
	}
	t.Run("staged since", func(t *testing.T) {
		f, _ := edited(t)
		writeFile(t, filepath.Join(f.src, "README.md"), "staged since\n", 0o644)
		g(t, f.src, "add", "README.md")
		writeFile(t, filepath.Join(f.src, "README.md"), "written since\n", 0o644)
		unchanged(t, f)
		if got := g(t, f.src, "show", ":README.md"); got != "staged since" {
			t.Fatalf("staged content = %q", got)
		}
	})
	// As git add -p leaves it: one version staged, a later one in the file.
	t.Run("partly staged before", func(t *testing.T) {
		f := newFixture(t)
		writeFile(t, filepath.Join(f.src, "README.md"), "staged part\n", 0o644)
		g(t, f.src, "add", "README.md")
		writeFile(t, filepath.Join(f.src, "README.md"), "staged part\nand the rest\n", 0o644)
		c, err := CaptureForPush(t.Context(), CaptureOptions{Worktree: f.src})
		if err != nil {
			t.Fatal(err)
		}
		before := stateOf(t, f.src)
		if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); err != nil {
			t.Fatal(err)
		}
		if after := stateOf(t, f.src); after.index != before.index || after.status != before.status {
			t.Fatalf("the push changed the index:\nbefore %+v\nafter  %+v", before, after)
		}
		unchanged(t, f)
		staged, file := g(t, f.src, "show", ":README.md"), g(t, f.src, "show", c.Commit+":README.md")
		if staged != "staged part" || file != "staged part\nand the rest" {
			t.Fatalf("staged %q, exported %q", staged, file)
		}
	})
	t.Run("committed since", func(t *testing.T) {
		f, _ := edited(t)
		g(t, f.src, "commit", "-q", "-am", "mine")
		unchanged(t, f)
	})
	t.Run("without its folder or its repository", func(t *testing.T) {
		for _, gone := range []string{"", ".git"} {
			f, _ := edited(t)
			if err := os.RemoveAll(filepath.Join(f.src, gone)); err != nil {
				t.Fatal(err)
			}
			if err := SettlePushed(t.Context(), f.src); err != nil {
				t.Fatalf("without %q: %v", gone, err)
			}
		}
	})
	t.Run("staged after the daemon stopped halfway", func(t *testing.T) {
		f, c := edited(t)
		writeFile(t, filepath.Join(f.src, "other.txt"), "staged since\n", 0o644)
		g(t, f.src, "add", "other.txt")
		writeFile(t, filepath.Join(f.src, "other.txt"), "written since\n", 0o644)
		g(t, f.src, "update-ref", "refs/heads/feat/x", c.Commit)
		lock := g(t, f.src, "rev-parse", "--path-format=absolute", "--git-path", "index.lock")
		writeFile(t, lock, lockMark, 0o644)
		if err := SettlePushed(t.Context(), f.src); err != nil {
			t.Fatal(err)
		}
		if got := g(t, f.src, "status", "--porcelain"); got != "AM other.txt" || g(t, f.src, "show", ":other.txt") != "staged since" {
			t.Fatalf("status = %q, staged %q", got, g(t, f.src, "show", ":other.txt"))
		}
		if _, err := os.Stat(lock); !os.IsNotExist(err) {
			t.Fatalf("the index is still locked: %v", err)
		}
	})
	for name, tc := range map[string]struct{ exported, staged string }{
		"staged in a folder that became a file": {exported: "docs", staged: "docs/unique"},
		"staged as a file that became a folder": {exported: "notes/new.txt", staged: "notes"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			replace := func(path, content string) {
				t.Helper()
				if err := os.RemoveAll(filepath.Join(f.src, strings.Split(path, "/")[0])); err != nil {
					t.Fatal(err)
				}
				writeFile(t, filepath.Join(f.src, path), content, 0o644)
			}
			replace(tc.exported, "exported\n")
			writeFile(t, filepath.Join(f.src, "README.md"), "exported\n", 0o644)
			c, err := CaptureForPush(t.Context(), CaptureOptions{Worktree: f.src})
			if err != nil {
				t.Fatal(err)
			}
			if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); err != nil {
				t.Fatal(err)
			}
			g(t, f.src, "update-ref", "refs/heads/feat/x", c.Commit)
			replace(tc.staged, "staged since\n")
			g(t, f.src, "add", tc.staged)
			replace(tc.staged, "written since\n")
			if err := SettlePushed(t.Context(), f.src); err != nil {
				t.Fatal(err)
			}
			if staged, readme := g(t, f.src, "show", ":"+tc.staged), g(t, f.src, "show", ":README.md"); staged != "staged since" || readme != "exported" {
				t.Fatalf("staged %q, README.md %q", staged, readme)
			}
		})
	}
	t.Run("with a ref git cannot read", func(t *testing.T) {
		for _, ref := range []string{exportedRef, pushedRef("feat/x")} {
			f, _ := edited(t)
			writeFile(t, filepath.Join(f.src, ".git", filepath.FromSlash(ref)), "broken\n", 0o644)
			if err := SettlePushed(t.Context(), f.src); err == nil {
				t.Fatalf("settled without knowing what %s says", ref)
			}
		}
	})
	t.Run("with git killed as it looks for the pushed commit", func(t *testing.T) {
		f, _ := edited(t)
		git, err := exec.LookPath("git")
		if err != nil {
			t.Fatal(err)
		}
		bin := t.TempDir()
		writeFile(t, filepath.Join(bin, "git"), "#!/bin/sh\ncase \"$*\" in *'rev-parse -q --verify refs/ao/moved/'*) kill -KILL $$ ;; esac\nexec '"+git+"' \"$@\"\n", 0o755)
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
		if err := SettlePushed(t.Context(), f.src); err == nil {
			t.Fatal("settled without knowing what was pushed")
		}
	})
	t.Run("with a repository git cannot read", func(t *testing.T) {
		f, _ := edited(t)
		writeFile(t, filepath.Join(f.src, ".git", "config"), "[broken\n", 0o644)
		if err := SettlePushed(t.Context(), f.src); err == nil {
			t.Fatal("settled a repository git could not read")
		}
	})
	t.Run("merging since", func(t *testing.T) {
		f, _ := edited(t)
		g(t, f.src, "branch", "other", g(t, f.src, "commit-tree", "-m", "other", "-p", "HEAD", "HEAD^{tree}"))
		g(t, f.src, "merge", "-q", "--no-commit", "--no-ff", "-s", "ours", "other")
		before := stateOf(t, f.src)
		if err := SettlePushed(t.Context(), f.src); !errors.Is(err, ErrOperationInProgress) || stateOf(t, f.src) != before {
			t.Fatalf("settled during a merge: %v, now %+v", err, stateOf(t, f.src))
		}
	})
	t.Run("rebasing since", func(t *testing.T) {
		f, _ := edited(t)
		g(t, f.src, "commit", "-q", "-am", "mine")
		_, _ = gitTry(f.src, "rebase", "-q", "--exec", "false", "HEAD^")
		if err := SettlePushed(t.Context(), f.src); !errors.Is(err, ErrOperationInProgress) {
			t.Fatalf("settled during a rebase: %v", err)
		}
	})
	t.Run("deleted on origin since", func(t *testing.T) {
		f, _ := edited(t)
		g(t, f.origin, "update-ref", "-d", "refs/heads/feat/x")
		unchanged(t, f)
	})
	t.Run("with origin away", func(t *testing.T) {
		f, _ := edited(t)
		if err := os.Rename(f.origin, f.origin+".away"); err != nil {
			t.Fatal(err)
		}
		before := stateOf(t, f.src)
		if err := SettlePushed(t.Context(), f.src); err == nil || stateOf(t, f.src) != before {
			t.Fatalf("settled without asking origin: %v", err)
		}
	})
	t.Run("staged while origin is asked", func(t *testing.T) {
		f, _ := edited(t)
		g(t, f.src, "update-ref", "-d", "refs/remotes/origin/feat/x")
		staging := filepath.Join(f.tmp, "staging-upload-pack")
		writeFile(t, staging, "#!/bin/sh\nunset GIT_DIR\ncd '"+f.src+"' && echo 'staged meanwhile' > README.md && git add README.md && echo later > README.md\nexec git-upload-pack \"$@\"\n", 0o755)
		g(t, f.src, "config", "remote.origin.uploadpack", staging)
		if err := SettlePushed(t.Context(), f.src); err != nil {
			t.Fatal(err)
		}
		if got := g(t, f.src, "show", ":README.md"); got != "staged meanwhile" {
			t.Fatalf("staged content = %q", got)
		}
	})
	t.Run("switched to a branch an earlier move pushed", func(t *testing.T) {
		f, _ := edited(t)
		g(t, f.src, "stash", "-q")
		g(t, f.src, "switch", "-q", "-c", "feat/y")
		writeFile(t, filepath.Join(f.src, "README.md"), "for feat/y\n", 0o644)
		c, err := CaptureForPush(t.Context(), CaptureOptions{Worktree: f.src})
		if err != nil {
			t.Fatal(err)
		}
		if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); err != nil {
			t.Fatal(err)
		}
		g(t, f.src, "switch", "-q", "feat/x")
		unchanged(t, f)
	})
	t.Run("a later export origin refused", func(t *testing.T) {
		f, first := edited(t)
		hook := filepath.Join(f.origin, "hooks", "pre-receive")
		writeFile(t, hook, "#!/bin/sh\nexit 1\n", 0o755)
		retry(t, f, ErrRemoteRejected)
		if err := SettlePushed(t.Context(), f.src); err != nil {
			t.Fatal(err)
		}
		if tip, staged := g(t, f.src, "rev-parse", "HEAD"), g(t, f.src, "show", ":README.md"); tip != first.Commit || staged != "exported" {
			t.Fatalf("settled at %s with %q, want %s, which origin has", tip, staged, first.Commit)
		}
		if got := g(t, f.src, "status", "--porcelain"); got != " M README.md" && got != "M README.md" {
			t.Fatalf("status = %q, want the later work uncommitted", got)
		}
	})
	t.Run("a later export that never arrived", func(t *testing.T) {
		f, _ := edited(t)
		away := f.origin + ".away"
		if err := os.Rename(f.origin, away); err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(f.src, "README.md"), "written since\n", 0o644)
		c, err := CaptureWorktree(t.Context(), CaptureOptions{Worktree: f.src})
		if err != nil {
			t.Fatal(err)
		}
		if err := PushBranch(t.Context(), f.src, c, GitHubFileLimit); err == nil {
			t.Fatal("pushed to a repository that is away")
		}
		if err := SettlePushed(t.Context(), f.src); err == nil {
			t.Fatal("settled without asking origin")
		}
		if err := os.Rename(away, f.origin); err != nil {
			t.Fatal(err)
		}
		unchanged(t, f)
	})
	t.Run("continued on origin", func(t *testing.T) {
		f, c := edited(t)
		cloud := filepath.Join(f.tmp, "cloud")
		g(t, f.tmp, "clone", "-q", "--branch", "feat/x", f.origin, cloud)
		g(t, cloud, "commit", "-q", "--allow-empty", "-m", "the agent went on")
		g(t, cloud, "push", "-q", "origin", "feat/x")
		g(t, f.src, "update-ref", "-d", "refs/remotes/origin/feat/x")
		if err := SettlePushed(t.Context(), f.src); err != nil {
			t.Fatal(err)
		}
		if tip := g(t, f.src, "rev-parse", "HEAD"); tip != c.Commit || g(t, f.src, "status", "--porcelain") != "" {
			t.Fatalf("settled at %s, want %s and nothing left", tip, c.Commit)
		}
	})
}
