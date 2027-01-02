package session

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type branchStateStore struct {
	*fakeStore
	writes int
}

func (s *branchStateStore) SetSessionBranchState(_ context.Context, id domain.SessionID, state domain.SessionBranchState) (bool, error) {
	rec := s.sessions[id]
	rec.BranchState = &state
	s.sessions[id] = rec
	s.writes++
	return true, nil
}

// newPushableRepo returns a repo whose main is pushed to a bare origin.
func newPushableRepo(t *testing.T) string {
	t.Helper()
	remote := t.TempDir()
	runGit(t, remote, "init", "--bare")
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	runGit(t, repo, "remote", "add", "origin", remote)
	runGit(t, repo, "push", "-u", "origin", "main")
	return repo
}

func commitFile(t *testing.T, repo, name string) {
	t.Helper()
	writeWorkspaceFile(t, repo, name, "package main\n")
	runGit(t, repo, "add", name)
	runGit(t, repo, "commit", "-m", "add "+name)
}

// headed sets want's Head to dir's checked-out commit.
func headed(t *testing.T, dir string, want domain.SessionBranchState) domain.SessionBranchState {
	t.Helper()
	want.Head = strings.TrimSpace(runGit(t, dir, "rev-parse", "HEAD"))
	return want
}

func TestReconcileSessionBranchStateTracksCommitsAndPushes(t *testing.T) {
	repo := newPushableRepo(t)
	runGit(t, repo, "checkout", "-b", "feat/x")
	commitFile(t, repo, "a.go")
	commitFile(t, repo, "b.go")

	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "refs/remotes/origin/main",
	}}
	svc := &Service{store: st}
	reconcile := func(want domain.SessionBranchState) {
		t.Helper()
		if err := svc.ReconcileSessionBranchState(context.Background(), "ao-1"); err != nil {
			t.Fatalf("reconcile: %v", err)
		}
		want = headed(t, repo, want)
		if got := st.sessions["ao-1"].BranchState; got == nil || *got != want {
			t.Fatalf("branch state = %+v, want %+v", got, want)
		}
	}

	// Tracking origin/main is not a push: the branch itself is not on the remote.
	runGit(t, repo, "branch", "--set-upstream-to", "origin/main")
	reconcile(domain.SessionBranchState{Branch: "feat/x", Commits: 2, Unpushed: 2, Base: "main", BaseRef: "origin/main"})

	runGit(t, repo, "push", "-u", "origin", "feat/x")
	pushed := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	reconcile(domain.SessionBranchState{Branch: "feat/x", Commits: 2, RemoteBranch: "origin/feat/x", RemoteHead: pushed, Unpushed: 0, Base: "main", BaseRef: "origin/main"})

	commitFile(t, repo, "c.go")
	reconcile(domain.SessionBranchState{Branch: "feat/x", Commits: 3, RemoteBranch: "origin/feat/x", RemoteHead: pushed, Unpushed: 1, Base: "main", BaseRef: "origin/main"})

	writes := st.writes
	reconcile(domain.SessionBranchState{Branch: "feat/x", Commits: 3, RemoteBranch: "origin/feat/x", RemoteHead: pushed, Unpushed: 1, Base: "main", BaseRef: "origin/main"})
	if st.writes != writes {
		t.Fatalf("unchanged facts were rewritten (%d writes, want %d)", st.writes, writes)
	}
}

func TestReconcileBranchStatesFollowsTheWorktreeBranch(t *testing.T) {
	repo := newPushableRepo(t)
	worktree := filepath.Join(t.TempDir(), "wt")
	runGit(t, repo, "worktree", "add", "-b", "ao/s1/root", worktree)
	// The agent moved to its own branch; the recorded branch is stale.
	runGit(t, worktree, "checkout", "-b", "ao/s1/feature")
	commitFile(t, worktree, "a.go")

	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["s1"] = domain.SessionRecord{ID: "s1", Metadata: domain.SessionMetadata{
		Branch: "ao/s1/root", WorkspacePath: worktree, DiffBaseRef: "refs/remotes/origin/main",
	}}
	svc := &Service{store: st}
	reconcile := func(want domain.SessionBranchState) {
		t.Helper()
		if err := svc.ReconcileBranchStates(context.Background()); err != nil {
			t.Fatalf("reconcile: %v", err)
		}
		want = headed(t, worktree, want)
		if got := st.sessions["s1"].BranchState; got == nil || *got != want {
			t.Fatalf("branch state = %+v, want %+v", got, want)
		}
	}
	reconcile(domain.SessionBranchState{Branch: "ao/s1/feature", Commits: 1, Unpushed: 1, Base: "main", BaseRef: "origin/main"})

	runGit(t, worktree, "checkout", "-b", "ao/s1/pr")
	reconcile(domain.SessionBranchState{Branch: "ao/s1/pr", Commits: 1, Unpushed: 1, Base: "main", BaseRef: "origin/main"})
}

func TestReconcileBranchStatesRunsGitOnlyWhenTipsMove(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("counts git through a shell wrapper")
	}
	repo := newPushableRepo(t)
	st := &branchStateStore{fakeStore: newFakeStore()}
	worktrees := map[domain.SessionID]string{}
	for _, id := range []domain.SessionID{"s1", "s2"} {
		worktree := filepath.Join(t.TempDir(), string(id))
		runGit(t, repo, "worktree", "add", "-b", "ao/"+string(id), worktree)
		commitFile(t, worktree, string(id)+".go")
		worktrees[id] = worktree
		st.sessions[id] = domain.SessionRecord{ID: id, Metadata: domain.SessionMetadata{
			WorkspacePath: worktree, DiffBaseRef: "refs/remotes/origin/main",
		}}
	}
	svc := &Service{store: st}
	gitCalls := countGitCalls(t)
	pass := func() int {
		t.Helper()
		before := gitCalls()
		if err := svc.ReconcileBranchStates(context.Background()); err != nil {
			t.Fatalf("reconcile: %v", err)
		}
		return gitCalls() - before
	}

	// One for-each-ref for the shared repository, then one commit count per
	// session; neither branch is on the remote, so no unpushed count.
	if got := pass(); got != 3 {
		t.Fatalf("first pass ran %d git processes, want 3", got)
	}
	if got := pass(); got != 1 {
		t.Fatalf("idle pass ran %d git processes, want only the for-each-ref", got)
	}
	commitFile(t, worktrees["s1"], "more.go")
	if got := pass(); got != 2 {
		t.Fatalf("pass after one commit ran %d git processes, want 2", got)
	}
	want := headed(t, worktrees["s1"], domain.SessionBranchState{Branch: "ao/s1", Commits: 2, Unpushed: 2, Base: "main", BaseRef: "origin/main"})
	if got := st.sessions["s1"].BranchState; got == nil || *got != want {
		t.Fatalf("s1 branch state = %+v, want %+v", got, want)
	}
}

// reconcileWith reconciles id on svc, whose fingerprint cache persists across
// calls, and returns the stored state.
func reconcileWith(t *testing.T, svc *Service, st *branchStateStore, id domain.SessionID) *domain.SessionBranchState {
	t.Helper()
	if err := svc.ReconcileSessionBranchState(context.Background(), id); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	return st.sessions[id].BranchState
}

func reconcileOne(t *testing.T, st *branchStateStore, id domain.SessionID) *domain.SessionBranchState {
	t.Helper()
	if err := (&Service{store: st}).ReconcileSessionBranchState(context.Background(), id); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	return st.sessions[id].BranchState
}

func TestReconcileSessionBranchStateCountsHowFarBehindTheBase(t *testing.T) {
	repo := newPushableRepo(t)
	runGit(t, repo, "checkout", "-b", "feat/x")
	commitFile(t, repo, "a.go")
	// The base moves on after the branch split: two commits land on main.
	runGit(t, repo, "checkout", "main")
	commitFile(t, repo, "m1.go")
	commitFile(t, repo, "m2.go")
	runGit(t, repo, "push", "origin", "main")
	runGit(t, repo, "checkout", "feat/x")

	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "refs/remotes/origin/main",
	}}
	want := headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 1, Unpushed: 1, Base: "main", BaseRef: "origin/main", Behind: 2})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("branch state = %+v, want %+v", got, want)
	}
}

func TestReconcileSessionBranchStateReportsConflictsWithTheBase(t *testing.T) {
	repo := newPushableRepo(t)
	writeWorkspaceFile(t, repo, "shared.go", "package main\n")
	runGit(t, repo, "add", "shared.go")
	runGit(t, repo, "commit", "-m", "add shared")
	runGit(t, repo, "push", "origin", "main")
	edit := func(content string) {
		t.Helper()
		writeWorkspaceFile(t, repo, "shared.go", content)
		runGit(t, repo, "commit", "-am", "edit shared")
	}
	runGit(t, repo, "checkout", "-b", "feat/x")
	edit("package main\n\nconst side = \"branch\"\n")
	// main edits the same lines after the split.
	runGit(t, repo, "checkout", "main")
	edit("package main\n\nconst side = \"main\"\n")
	runGit(t, repo, "push", "origin", "main")
	runGit(t, repo, "checkout", "feat/x")

	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "refs/remotes/origin/main",
	}}
	want := headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 1, Unpushed: 1, Base: "main", BaseRef: "origin/main", Behind: 1, Conflicts: true})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("branch state = %+v, want %+v", got, want)
	}
}

// A partial clone missing the merge's blobs leaves conflicts unknown without
// fetching them, and the merge is retried once they arrive with no tip moving.
func TestReconcileSessionBranchStateRetriesAConflictMergeThatCouldNotDecide(t *testing.T) {
	clone, _ := bloblessConflictClone(t)
	runGit(t, clone, "checkout", "--quiet", "feat/x")
	before := missingObjects(t, clone)

	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: clone, DiffBaseRef: "refs/remotes/origin/main",
	}}
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	svc := &Service{store: st, clock: func() time.Time { return now }}
	ctx := context.Background()
	conflicts := func() bool {
		t.Helper()
		if err := svc.ReconcileSessionBranchState(ctx, "ao-1"); err != nil {
			t.Fatalf("reconcile: %v", err)
		}
		got := st.sessions["ao-1"].BranchState
		if got == nil || got.Commits != 1 || got.Behind != 1 {
			t.Fatalf("branch state = %+v, want 1 ahead and 1 behind", got)
		}
		return got.Conflicts
	}

	if before == 0 || conflicts() {
		t.Fatal("conflicts reported while the merge's blobs are missing")
	}
	if after := missingObjects(t, clone); after != before {
		t.Fatalf("the branch refresh fetched %d missing objects", before-after)
	}
	if _, err := gitWorkspaceOutput(ctx, clone, "log", "--patch", "--all"); err != nil {
		t.Fatalf("an ordinary read should still fetch on demand: %v", err)
	}
	if conflicts() {
		t.Fatal("an unknown merge was retried before conflictMissRecheck passed")
	}
	now = now.Add(conflictMissRecheck)
	if !conflicts() {
		t.Fatal("conflicts not reported once the blobs are local")
	}
}

func TestReconcileSessionBranchStateLabelsALocalBase(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	runGit(t, repo, "checkout", "-b", "feat/x")
	commitFile(t, repo, "a.go")

	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "refs/heads/main",
	}}
	want := headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 1, Unpushed: 1, Base: "main", BaseRef: "main"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("branch state = %+v, want %+v", got, want)
	}
}

// A base known only as a recorded commit has no branch to be behind, so the
// state must not claim "0 behind".
func TestReconcileSessionBranchStateLeavesBaseUnsetForARecordedCommit(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	baseSHA := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "checkout", "-b", "feat/x")
	commitFile(t, repo, "a.go")

	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseSHA: baseSHA,
	}}
	want := headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 1, Unpushed: 1})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("branch state = %+v, want %+v", got, want)
	}
}

func TestBranchBaseNames(t *testing.T) {
	for ref, want := range map[string][2]string{
		"refs/remotes/origin/main":          {"main", "origin/main"},
		"refs/remotes/upstream/release/1.2": {"release/1.2", "upstream/release/1.2"},
		"refs/heads/main":                   {"main", "main"},
		"refs/heads/release/1.2":            {"release/1.2", "release/1.2"},
	} {
		name, display := branchBaseNames(ref)
		if name != want[0] || display != want[1] {
			t.Errorf("branchBaseNames(%q) = %q, %q; want %q, %q", ref, name, display, want[0], want[1])
		}
	}
}

func TestReconcileSessionBranchStateSkipsTerminatedSessions(t *testing.T) {
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", IsTerminated: true, Metadata: domain.SessionMetadata{WorkspacePath: t.TempDir()}}
	if err := (&Service{store: st}).ReconcileSessionBranchState(context.Background(), "ao-1"); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if st.writes != 0 {
		t.Fatalf("terminated session got %d branch writes", st.writes)
	}
}

// countGitCalls puts a logging git first on PATH and returns a counter of the
// git processes started since.
func countGitCalls(t *testing.T) func() int {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	log := filepath.Join(dir, "calls")
	script := "#!/bin/sh\necho >> '" + log + "'\nexec '" + realGit + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return func() int {
		raw, _ := os.ReadFile(log)
		return strings.Count(string(raw), "\n")
	}
}

// newStaleForkRepo builds a fork checkout: origin is the fork, whose main still
// sits where the fork was made, and upstream is the PR's repository, whose main
// is upstreamCommits commits further on. The session branch feat/x is cut from
// upstream's main, adds shared.go, and is pushed to origin.
func newStaleForkRepo(t *testing.T, upstreamCommits int) (repo, upstreamTip string) {
	t.Helper()
	repo = newPushableRepo(t)
	runGit(t, repo, "checkout", "-b", "upstream-work")
	for i := 0; i < upstreamCommits; i++ {
		commitFile(t, repo, "upstream"+strconv.Itoa(i)+".go")
	}
	upstreamTip = strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	// The URL only identifies the repository; nothing is fetched from it.
	runGit(t, repo, "remote", "add", "upstream", "https://github.com/acme/app.git")
	runGit(t, repo, "update-ref", "refs/remotes/upstream/main", upstreamTip)
	runGit(t, repo, "checkout", "-b", "feat/x")
	runGit(t, repo, "branch", "-D", "upstream-work")
	writeWorkspaceFile(t, repo, "shared.go", "package main\n\nconst side = \"branch\"\n")
	runGit(t, repo, "add", "shared.go")
	runGit(t, repo, "commit", "-m", "task")
	runGit(t, repo, "push", "-u", "origin", "feat/x")
	return repo, upstreamTip
}

// advanceUpstream lands a commit on top of parent that edits shared.go against
// the session branch, without checking it out, and returns it.
func advanceUpstream(t *testing.T, repo, parent string) string {
	t.Helper()
	runGit(t, repo, "checkout", "-b", "upstream-next", parent)
	writeWorkspaceFile(t, repo, "shared.go", "package main\n\nconst side = \"upstream\"\n")
	runGit(t, repo, "add", "shared.go")
	runGit(t, repo, "commit", "-m", "upstream edits shared")
	next := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "checkout", "feat/x")
	runGit(t, repo, "branch", "-D", "upstream-next")
	return next
}

func acmePR(baseSHA string) domain.PullRequest {
	return domain.PullRequest{Provider: "github", Host: "github.com", Repo: "acme/app", Number: 7, TargetBranch: "main", BaseSHA: baseSHA}
}

func TestReconcileBranchStatePartialCloneMissingPRBase(t *testing.T) {
	repo, _ := newStaleForkRepo(t, 2)
	runGit(t, repo, "config", "remote.origin.promisor", "true")
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	st.prs["ao-1"] = []domain.PullRequest{acmePR(strings.Repeat("a", 40))}
	svc := &Service{store: st}
	for commits := 1; commits <= 2; commits++ {
		got := reconcileWith(t, svc, st, "ao-1")
		if got == nil || got.BaseRef != "upstream/main" || got.Commits != commits {
			t.Fatalf("branch state = %+v, want %d commits against upstream/main", got, commits)
		}
		if commits == 1 {
			commitFile(t, repo, "next.go")
		}
	}
}

// A fork's origin/main lags the PR's real target, so counting against it
// would report every upstream commit since the fork as the session's work and
// never see the branch fall behind or conflict.
func TestReconcileBranchStateCountsAgainstThePRTargetOfAStaleFork(t *testing.T) {
	repo, upstreamTip := newStaleForkRepo(t, 5)
	pushed := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	// One service across passes, so its fingerprint cache is in play.
	svc := &Service{store: st}
	pushedState := func(want domain.SessionBranchState) domain.SessionBranchState {
		want.Branch, want.RemoteBranch, want.RemoteHead = "feat/x", "origin/feat/x", pushed
		return headed(t, repo, want)
	}

	// Without a PR the recorded base still applies.
	want := pushedState(domain.SessionBranchState{Commits: 6, Base: "main", BaseRef: "origin/main"})
	if got := reconcileWith(t, svc, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("no PR: branch state = %+v, want %+v", got, want)
	}

	st.prs["ao-1"] = []domain.PullRequest{acmePR(upstreamTip)}
	want = pushedState(domain.SessionBranchState{Commits: 1, Base: "main", BaseRef: "upstream/main"})
	if got := reconcileWith(t, svc, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("with PR: branch state = %+v, want %+v", got, want)
	}

	// A fetch moves only the PR target's tracking ref; the provider snapshot is
	// older. The fingerprint must still notice, and the further tip wins.
	next := advanceUpstream(t, repo, upstreamTip)
	runGit(t, repo, "update-ref", "refs/remotes/upstream/main", next)
	want = pushedState(domain.SessionBranchState{Commits: 1, Base: "main", BaseRef: "upstream/main", Behind: 1, Conflicts: true})
	if got := reconcileWith(t, svc, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("after upstream moved: branch state = %+v, want %+v", got, want)
	}

	runGit(t, repo, "remote", "rename", "upstream", "team/upstream")
	want.BaseRef = "team/upstream/main"
	if got := reconcileWith(t, svc, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("after remote rename: branch state = %+v, want %+v", got, want)
	}

	writes := st.writes
	reconcileWith(t, svc, st, "ao-1")
	if st.writes != writes {
		t.Fatalf("unchanged facts were rewritten (%d writes, want %d)", st.writes, writes)
	}
}

// With no remote for the PR's repository, the provider's base snapshot is the
// target; a snapshot whose commit is not local leaves the recorded base.
func TestReconcileBranchStateUsesTheProviderBaseWithoutAMatchingRemote(t *testing.T) {
	repo, upstreamTip := newStaleForkRepo(t, 3)
	runGit(t, repo, "remote", "remove", "upstream")
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	// One service across passes, so its fingerprint cache is in play.
	svc := &Service{store: st}
	check := func(baseSHA string, commits, behind int, conflicts bool, baseRef string) {
		t.Helper()
		st.prs["ao-1"] = []domain.PullRequest{acmePR(baseSHA)}
		got := reconcileWith(t, svc, st, "ao-1")
		if got == nil || got.Commits != commits || got.Behind != behind || got.Conflicts != conflicts || got.Base != "main" || got.BaseRef != baseRef {
			t.Fatalf("base %s: branch state = %+v, want %d commits, %d behind, conflicts %v, against %s", baseSHA, got, commits, behind, conflicts, baseRef)
		}
	}
	check(upstreamTip, 1, 0, false, "main")
	// Only the provider snapshot moves: no local ref does.
	check(advanceUpstream(t, repo, upstreamTip), 1, 1, true, "main")
	check(strings.Repeat("f", 40), 4, 0, false, "origin/main")
}

// A stacked PR targets its parent's branch, so the parent's commits are not
// the session's even though the recorded base is main.
func TestReconcileBranchStateCountsAStackedPRAgainstItsParent(t *testing.T) {
	repo := newPushableRepo(t)
	runGit(t, repo, "checkout", "-b", "feat/parent")
	commitFile(t, repo, "p1.go")
	commitFile(t, repo, "p2.go")
	parent := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "checkout", "-b", "feat/child")
	commitFile(t, repo, "c1.go")
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	if got := reconcileOne(t, st, "ao-1"); got == nil || got.Commits != 3 {
		t.Fatalf("no PR: branch state = %+v, want 3 commits on main", got)
	}
	st.prs["ao-1"] = []domain.PullRequest{{Provider: "github", Host: "github.com", Repo: "acme/app", Number: 8, TargetBranch: "feat/parent", BaseSHA: parent}}
	want := headed(t, repo, domain.SessionBranchState{Branch: "feat/child", Commits: 1, Unpushed: 1, Base: "feat/parent", BaseRef: "feat/parent"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("stacked PR: branch state = %+v, want %+v", got, want)
	}
}

func TestPRBranchBasePicksTheFurtherTargetTip(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "branch", "-M", "main")
	older := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	commitFile(t, repo, "newer.go")
	newer := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "checkout", "-b", "rewritten", older)
	commitFile(t, repo, "rewritten.go")
	rewritten := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	const ref = "refs/remotes/upstream/main"
	for name, tc := range map[string]struct {
		snapshot, tip, wantSHA, wantRef string
		ok, missing                     bool
	}{
		"snapshot ahead of the tracking ref": {snapshot: newer, tip: older, wantSHA: newer, wantRef: ref, ok: true},
		"tracking ref ahead of the snapshot": {snapshot: older, tip: newer, wantSHA: newer, wantRef: ref, ok: true},
		"rewritten target trusts provider":   {snapshot: rewritten, tip: newer, wantSHA: rewritten, wantRef: ref, ok: true},
		"snapshot not available locally":     {snapshot: strings.Repeat("f", 40), tip: older, wantSHA: older, wantRef: ref, ok: true, missing: true},
		"no tracking ref":                    {snapshot: newer, wantSHA: newer, wantRef: "refs/heads/main", ok: true},
		"nothing available":                  {snapshot: strings.Repeat("f", 40), wantRef: "refs/heads/main", missing: true},
	} {
		prRef := ref
		if tc.tip == "" {
			prRef = ""
		}
		sha, gotRef, ok, missing, known := prBranchBase(context.Background(), repo, domain.PullRequest{TargetBranch: "main", BaseSHA: tc.snapshot}, prRef, tc.tip)
		if !known {
			t.Errorf("%s: prBranchBase could not order the tips", name)
			continue
		}
		if sha != tc.wantSHA || gotRef != tc.wantRef || ok != tc.ok || missing != tc.missing {
			t.Errorf("%s: prBranchBase = %q, %q, %v, missing %v; want %q, %q, %v, missing %v", name, sha, gotRef, ok, missing, tc.wantSHA, tc.wantRef, tc.ok, tc.missing)
		}
	}
}

func TestPRRemotePrefersOriginAndMatchesTheRepository(t *testing.T) {
	pr := acmePR("")
	remotes := map[string]string{
		"fork":     "https://github.com/me/app.git",
		"upstream": "git@github.com:acme/app.git",
		"mirror":   "https://github.com/acme/app",
	}
	if got := prRemote(remotes, pr); got != "mirror" {
		t.Fatalf("prRemote = %q, want the first matching remote by name", got)
	}
	remotes["origin"] = "https://github.com/ACME/app.git"
	if got := prRemote(remotes, pr); got != "origin" {
		t.Fatalf("prRemote = %q, want origin", got)
	}
	if got := prRemote(map[string]string{"fork": "https://github.com/me/app.git"}, pr); got != "" {
		t.Fatalf("prRemote = %q, want no match", got)
	}
	if got := prRemote(remotes, domain.PullRequest{Provider: "github", Host: "github.com", TargetBranch: "main"}); got != "" {
		t.Fatalf("prRemote without a PR repository = %q, want no match", got)
	}
}

// Matching a PR to its remote must not cost an idle pass any git process
// beyond the for-each-ref, and must notice a remote added later.
func TestReconcileBranchStatesWithAPRRunsGitOnlyWhenSomethingMoves(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("counts git through a shell wrapper")
	}
	repo, upstreamTip := newStaleForkRepo(t, 2)
	runGit(t, repo, "remote", "remove", "upstream")
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	st.prs["ao-1"] = []domain.PullRequest{acmePR(upstreamTip)}
	svc := &Service{store: st}
	gitCalls := countGitCalls(t)
	pass := func() int {
		t.Helper()
		before := gitCalls()
		if err := svc.ReconcileBranchStates(context.Background()); err != nil {
			t.Fatalf("reconcile: %v", err)
		}
		return gitCalls() - before
	}
	pass()
	if got := pass(); got != 1 {
		t.Fatalf("idle pass ran %d git processes, want only the for-each-ref", got)
	}
	if got := st.sessions["ao-1"].BranchState; got == nil || got.BaseRef != "main" || got.Commits != 1 {
		t.Fatalf("branch state = %+v, want 1 commit on the provider base", got)
	}

	runGit(t, repo, "remote", "add", "upstream", "https://github.com/acme/app.git")
	runGit(t, repo, "update-ref", "refs/remotes/upstream/main", upstreamTip)
	pass()
	if got := st.sessions["ao-1"].BranchState; got == nil || got.BaseRef != "upstream/main" || got.Commits != 1 {
		t.Fatalf("after adding the PR's remote: branch state = %+v, want 1 commit on upstream/main", got)
	}
	if got := pass(); got != 1 {
		t.Fatalf("idle pass after adding a remote ran %d git processes, want only the for-each-ref", got)
	}
}

// A failed remote read must not be cached as "no remotes", or the PR's
// tracking ref would stay unused until the config file next changes. Git's
// no-match answer, by contrast, is a real empty result worth caching.
func TestRepoRemoteURLsCachesAnswersButNotFailures(t *testing.T) {
	repo := newWorkspaceRepo(t)
	commonDir := filepath.Join(repo, ".git")
	svc := &Service{branchRemotes: map[string]branchRemoteURLs{}}

	if urls, ok := svc.repoRemoteURLs(context.Background(), commonDir, repo); !ok || len(urls) != 0 {
		t.Fatalf("no remotes: urls = %v, ok %v; want none, ok", urls, ok)
	}
	if _, cached := svc.branchRemotes[commonDir]; !cached {
		t.Fatal("git's no-match answer was not cached")
	}

	runGit(t, repo, "remote", "add", "upstream", "https://github.com/acme/app.git")
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if urls, ok := svc.repoRemoteURLs(canceled, commonDir, repo); ok || urls != nil {
		t.Fatalf("failed read: urls = %v, ok %v; want nil, not ok", urls, ok)
	}
	// The config is unchanged since the failure, so only a retry finds it.
	if urls, _ := svc.repoRemoteURLs(context.Background(), commonDir, repo); urls["upstream"] != "https://github.com/acme/app.git" {
		t.Fatalf("read after a failure: urls = %v, want upstream", urls)
	}
}

// When the remote matching the PR's repository changes but both tracking refs
// hold the same commit, no tip moves; the base must still be relabelled.
func TestReconcileBranchStateRelabelsTheBaseWhenThePRRemoteChanges(t *testing.T) {
	repo, upstreamTip := newStaleForkRepo(t, 2)
	runGit(t, repo, "update-ref", "refs/remotes/origin/main", upstreamTip)
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	st.prs["ao-1"] = []domain.PullRequest{acmePR(upstreamTip)}
	svc := &Service{store: st}
	reconcile := func(wantRef string) {
		t.Helper()
		if err := svc.ReconcileSessionBranchState(context.Background(), "ao-1"); err != nil {
			t.Fatalf("reconcile: %v", err)
		}
		if got := st.sessions["ao-1"].BranchState; got == nil || got.BaseRef != wantRef || got.Commits != 1 {
			t.Fatalf("branch state = %+v, want 1 commit against %s", got, wantRef)
		}
	}
	reconcile("upstream/main")
	// origin now points at the PR's repository and upstream elsewhere; both
	// main refs still hold the same commit.
	runGit(t, repo, "remote", "set-url", "upstream", "https://github.com/someone-else/app.git")
	runGit(t, repo, "remote", "set-url", "origin", "https://github.com/acme/app.git")
	reconcile("origin/main")
}

// A provider base that was not local can arrive later through a ref branch
// state never reads, as the PR files view fetches it into refs/ao/pr. The next
// pass must pick it up although no ref it reads moved.
func TestReconcileBranchStateRechecksAProviderBaseThatArrivesLater(t *testing.T) {
	repo, upstreamTip := newStaleForkRepo(t, 2)
	// The provider's base is one commit past the tracking ref and exists only
	// in another clone for now.
	other := filepath.Join(t.TempDir(), "other")
	runGit(t, t.TempDir(), "clone", "--quiet", repo, other)
	// A clone does not copy the source's local identity, and CI has no global one.
	runGit(t, other, "config", "user.email", "ao@example.com")
	runGit(t, other, "config", "user.name", "AO Tests")
	runGit(t, other, "checkout", "--quiet", "-b", "next", upstreamTip)
	commitFile(t, other, "upstream-next.go")
	next := strings.TrimSpace(runGit(t, other, "rev-parse", "HEAD"))

	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	st.prs["ao-1"] = []domain.PullRequest{acmePR(next)}
	// One service across passes, so its fingerprint cache is in play.
	svc := &Service{store: st}
	check := func(behind int) {
		t.Helper()
		if err := svc.ReconcileSessionBranchState(context.Background(), "ao-1"); err != nil {
			t.Fatalf("reconcile: %v", err)
		}
		got := st.sessions["ao-1"].BranchState
		if got == nil || got.Commits != 1 || got.Behind != behind || got.BaseRef != "upstream/main" {
			t.Fatalf("branch state = %+v, want 1 commit, %d behind upstream/main", got, behind)
		}
	}
	check(0)
	writes := st.writes
	check(0)
	if st.writes != writes {
		t.Fatal("unchanged facts were rewritten while the provider base was missing")
	}
	runGit(t, repo, "fetch", "--quiet", other, "next:refs/ao/pr/7/base")
	check(1)
}

// failGitWhenArg puts a git first on PATH that fails, with exit status 128,
// every command given arg and passes everything else through, until the
// returned func restores PATH.
func failGitWhenArg(t *testing.T, arg string) (restore func()) {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	script := "#!/bin/sh\nfor arg in \"$@\"; do [ \"$arg\" = '" + arg + "' ] && exit 128; done\nexec '" + realGit + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	path := os.Getenv("PATH")
	t.Setenv("PATH", dir+string(os.PathListSeparator)+path)
	return func() { t.Setenv("PATH", path) }
}

// failGitConfigReads fails every remote-URL read.
func failGitConfigReads(t *testing.T) (restore func()) {
	t.Helper()
	return failGitWhenArg(t, "--show-origin")
}

// A failed remote read leaves the PR's base unknown, so the pass must keep the
// last facts rather than fall back as if no remote matched, and retry later.
func TestReconcileBranchStateKeepsFactsWhenTheRemoteReadFails(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fails git through a shell wrapper")
	}
	repo, upstreamTip := newStaleForkRepo(t, 2)
	next := advanceUpstream(t, repo, upstreamTip)
	runGit(t, repo, "update-ref", "refs/remotes/upstream/main", next)
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	st.prs["ao-1"] = []domain.PullRequest{acmePR(next)}
	svc := &Service{store: st}
	before := reconcileWith(t, svc, st, "ao-1")
	if before == nil || before.BaseRef != "upstream/main" || before.Behind != 1 || !before.Conflicts {
		t.Fatalf("branch state = %+v, want 1 behind upstream/main with conflicts", before)
	}
	kept := *before

	// The provider snapshot falls back to the fork point, and the config file
	// changes so the cached remotes are read again, which now fails.
	st.prs["ao-1"] = []domain.PullRequest{acmePR(upstreamTip)}
	runGit(t, repo, "config", "ao.test", "touched")
	restore := failGitConfigReads(t)
	writes := st.writes
	if got := reconcileWith(t, svc, st, "ao-1"); got == nil || *got != kept || st.writes != writes {
		t.Fatalf("after a failed remote read: branch state = %+v (%d writes), want the last facts %+v kept", got, st.writes-writes, kept)
	}

	restore()
	if got := reconcileWith(t, svc, st, "ao-1"); got == nil || got.BaseRef != "upstream/main" || got.Behind != 1 {
		t.Fatalf("after the read recovers: branch state = %+v, want 1 behind upstream/main", got)
	}
}

// Git answers the remote query from included config files too, so an edit to
// one must refresh the cached remotes, while an unchanged set stays a cache
// hit that starts no git process.
func TestRepoRemoteURLsFollowsIncludedConfig(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("counts git through a shell wrapper")
	}
	repo := newWorkspaceRepo(t)
	commonDir := filepath.Join(repo, ".git")
	included := filepath.Join(t.TempDir(), "remotes.cfg")
	writeIncluded := func(url string) {
		t.Helper()
		if err := os.WriteFile(included, []byte("[remote \"upstream\"]\n\turl = "+url+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeIncluded("https://github.com/acme/app.git")
	runGit(t, repo, "config", "include.path", included)
	svc := &Service{branchRemotes: map[string]branchRemoteURLs{}}
	gitCalls := countGitCalls(t)
	read := func() (string, int) {
		t.Helper()
		before := gitCalls()
		urls, ok := svc.repoRemoteURLs(context.Background(), commonDir, repo)
		if !ok {
			t.Fatal("remote read failed")
		}
		return urls["upstream"], gitCalls() - before
	}

	if url, _ := read(); url != "https://github.com/acme/app.git" {
		t.Fatalf("upstream = %q, want the included URL", url)
	}
	if _, calls := read(); calls != 0 {
		t.Fatalf("unchanged config ran %d git processes, want a cache hit", calls)
	}
	writeIncluded("https://github.com/someone-else/app.git")
	if url, _ := read(); url != "https://github.com/someone-else/app.git" {
		t.Fatalf("after editing the included file: upstream = %q, want the new URL", url)
	}
}

// A failed ancestry query is not "not an ancestor": reading it that way would
// pick the provider's older snapshot over a newer tracking tip and cache it.
func TestReconcileBranchStateWritesNothingWhenAncestryIsUnknown(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fails git through a shell wrapper")
	}
	repo, upstreamTip := newStaleForkRepo(t, 2)
	next := advanceUpstream(t, repo, upstreamTip)
	runGit(t, repo, "update-ref", "refs/remotes/upstream/main", next)
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	// The provider's snapshot is local but older than the tracking tip.
	st.prs["ao-1"] = []domain.PullRequest{acmePR(upstreamTip)}
	svc := &Service{store: st}

	restore := failGitWhenArg(t, "--is-ancestor")
	if got := reconcileWith(t, svc, st, "ao-1"); got != nil || st.writes != 0 {
		t.Fatalf("with ancestry unknown: branch state = %+v (%d writes), want nothing written", got, st.writes)
	}
	restore()
	if got := reconcileWith(t, svc, st, "ao-1"); got == nil || got.BaseRef != "upstream/main" || got.Behind != 1 || !got.Conflicts {
		t.Fatalf("after ancestry recovers: branch state = %+v, want 1 behind upstream/main with conflicts", got)
	}
}

func TestAttachPRRefsUsesEachWorktreeConfig(t *testing.T) {
	repo := newWorkspaceRepo(t)
	worktree := filepath.Join(t.TempDir(), "linked")
	runGit(t, repo, "config", "extensions.worktreeConfig", "true")
	runGit(t, repo, "worktree", "add", "-b", "linked", worktree)
	const url = "https://github.com/acme/app.git"
	runGit(t, repo, "config", "--worktree", "remote.origin.url", url)

	svc := &Service{branchRemotes: map[string]branchRemoteURLs{}}
	targets := []branchTarget{
		{rec: domain.SessionRecord{Metadata: domain.SessionMetadata{WorkspacePath: repo}}, pr: acmePR(""), hasPR: true},
		{rec: domain.SessionRecord{Metadata: domain.SessionMetadata{WorkspacePath: worktree}}, pr: acmePR(""), hasPR: true},
	}
	commonDir := filepath.Join(repo, ".git")
	svc.attachPRRefs(context.Background(), commonDir, targets)
	if targets[0].prRef != "refs/remotes/origin/main" || targets[1].prRef != "" {
		t.Fatalf("initial refs = %q, %q; want only the main worktree's origin", targets[0].prRef, targets[1].prRef)
	}

	runGit(t, worktree, "config", "--worktree", "remote.upstream.url", url)
	svc.attachPRRefs(context.Background(), commonDir, targets)
	if targets[0].prRef != "refs/remotes/origin/main" || targets[1].prRef != "refs/remotes/upstream/main" {
		t.Fatalf("updated refs = %q, %q; want origin and upstream respectively", targets[0].prRef, targets[1].prRef)
	}
}

func TestRepoRemoteURLsFollowsOnBranchInclude(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("counts git through a shell wrapper")
	}
	repo := newWorkspaceRepo(t)
	commonDir := filepath.Join(repo, ".git")
	included := filepath.Join(t.TempDir(), "remotes.cfg")
	const url = "https://github.com/acme/app.git"
	runGit(t, repo, "config", "--file", included, "remote.upstream.url", url)
	runGit(t, repo, "config", "includeIf.onbranch:pr-target.path", included)
	svc := &Service{branchRemotes: map[string]branchRemoteURLs{}}
	read := func(want string) {
		t.Helper()
		urls, ok := svc.repoRemoteURLs(context.Background(), commonDir, repo)
		if !ok || urls["upstream"] != want {
			t.Fatalf("upstream = %q, ok %v; want %q", urls["upstream"], ok, want)
		}
	}

	read("")
	runGit(t, repo, "checkout", "-b", "pr-target")
	read(url)
	gitCalls := countGitCalls(t)
	read(url)
	if calls := gitCalls(); calls != 0 {
		t.Fatalf("unchanged branch ran %d git processes, want a cache hit", calls)
	}
	runGit(t, repo, "checkout", "--detach")
	read("")
}

func TestReconcileBranchStateKeepsFactsWhenSnapshotLookupFails(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fails git through a shell wrapper")
	}
	repo, trackingTip := newStaleForkRepo(t, 2)
	snapshot := advanceUpstream(t, repo, trackingTip)
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "origin/main",
	}}
	svc := &Service{store: st}
	before := reconcileWith(t, svc, st, "ao-1")
	if before == nil {
		t.Fatal("expected branch facts before the snapshot lookup")
	}
	writes := st.writes
	st.prs["ao-1"] = []domain.PullRequest{acmePR(snapshot)}

	restore := failGitWhenArg(t, "cat-file")
	if got := reconcileWith(t, svc, st, "ao-1"); got != before || st.writes != writes {
		t.Fatalf("after snapshot lookup fails: branch state = %+v (%d writes), want %+v (%d writes)", got, st.writes, before, writes)
	}
	restore()
	if got := reconcileWith(t, svc, st, "ao-1"); got == nil || got.BaseRef != "upstream/main" || got.Behind != 1 || !got.Conflicts {
		t.Fatalf("after snapshot lookup recovers: branch state = %+v, want 1 behind upstream/main with conflicts", got)
	}
}

// addBareRemote adds a bare repository as remote name of repo.
func addBareRemote(t *testing.T, repo, name string) {
	t.Helper()
	remote := t.TempDir()
	runGit(t, remote, "init", "--bare")
	runGit(t, repo, "remote", "add", name, remote)
}

func TestReconcileSessionBranchStateReadsTheRemoteTheBranchWasPushedTo(t *testing.T) {
	repo := newPushableRepo(t)
	addBareRemote(t, repo, "upstream")
	runGit(t, repo, "checkout", "-b", "feat/x")
	commitFile(t, repo, "a.go")
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "refs/remotes/origin/main",
	}}

	// A same-repository PR pushed to a remote other than origin, without
	// setting an upstream: the branch is pushed, not "1 commit not pushed".
	runGit(t, repo, "push", "upstream", "feat/x")
	tip := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	want := headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 1, RemoteBranch: "upstream/feat/x", RemoteHead: tip, Base: "main", BaseRef: "origin/main"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("branch state = %+v, want %+v", got, want)
	}

	// The remote git config pushes the branch to wins over one at the tip.
	runGit(t, repo, "push", "origin", "feat/x")
	commitFile(t, repo, "b.go")
	runGit(t, repo, "push", "upstream", "feat/x")
	runGit(t, repo, "config", "branch.feat/x.pushRemote", "origin")
	want = headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 2, RemoteBranch: "origin/feat/x", RemoteHead: tip, Unpushed: 1, Base: "main", BaseRef: "origin/main"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("with pushRemote=origin: branch state = %+v, want %+v", got, want)
	}

	// remote.pushDefault is honoured the same way.
	runGit(t, repo, "config", "--unset", "branch.feat/x.pushRemote")
	runGit(t, repo, "config", "remote.pushDefault", "upstream")
	pushed := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	want = headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 2, RemoteBranch: "upstream/feat/x", RemoteHead: pushed, Base: "main", BaseRef: "origin/main"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("with pushDefault=upstream: branch state = %+v, want %+v", got, want)
	}
}

func TestReconcileSessionBranchStateCountsCommitsOnlyTheRemoteHas(t *testing.T) {
	repo := newPushableRepo(t)
	runGit(t, repo, "checkout", "-b", "feat/x")
	commitFile(t, repo, "a.go")
	commitFile(t, repo, "b.go")
	runGit(t, repo, "push", "-u", "origin", "feat/x")
	remoteTip := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	// The local branch drops the pushed b.go and takes a different commit, as
	// after the remote branch was force-moved or another clone pushed: the two
	// have diverged by one commit each.
	runGit(t, repo, "reset", "--hard", "HEAD~1")
	commitFile(t, repo, "c.go")
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "refs/remotes/origin/main",
	}}
	want := headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 2, RemoteBranch: "origin/feat/x", RemoteHead: remoteTip, Unpushed: 1, RemoteAhead: 1, Base: "main", BaseRef: "origin/main"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("branch state = %+v, want %+v", got, want)
	}

	// Taking the remote commit in clears it; only the local one is left to push.
	runGit(t, repo, "merge", "--no-edit", "origin/feat/x")
	want = headed(t, repo, domain.SessionBranchState{Branch: "feat/x", Commits: 4, RemoteBranch: "origin/feat/x", RemoteHead: remoteTip, Unpushed: 2, Base: "main", BaseRef: "origin/main"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("after merging the remote: branch state = %+v, want %+v", got, want)
	}
}

// A remote named team/fork keeps its branch topic at
// refs/remotes/team/fork/topic, a path that also reads as a remote "team"
// holding a branch fork/topic. No remote team exists, so the local fork/topic
// branch is not pushed.
func TestReconcileSessionBranchStateIgnoresAnotherBranchOfASlashNamedRemote(t *testing.T) {
	repo := newPushableRepo(t)
	addBareRemote(t, repo, "team/fork")
	runGit(t, repo, "checkout", "-b", "topic")
	commitFile(t, repo, "theirs.go")
	runGit(t, repo, "push", "team/fork", "topic")
	runGit(t, repo, "checkout", "-b", "fork/topic", "main")
	commitFile(t, repo, "mine.go")
	if got := strings.TrimSpace(runGit(t, repo, "for-each-ref", "--format=%(refname)", "refs/remotes/team/fork/topic")); got == "" {
		t.Fatal("fixture: team/fork's topic was not fetched into refs/remotes/team/fork/topic")
	}
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "refs/remotes/origin/main",
	}}
	want := headed(t, repo, domain.SessionBranchState{Branch: "fork/topic", Commits: 1, Unpushed: 1, Base: "main", BaseRef: "origin/main"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("branch state = %+v, want %+v", got, want)
	}
}

// A push remote whose name has a slash is read like any other: a commit only
// it has means the branch must sync before it can push.
func TestReconcileSessionBranchStateReadsAConfiguredSlashNamedPushRemote(t *testing.T) {
	repo := newPushableRepo(t)
	addBareRemote(t, repo, "team/fork")
	runGit(t, repo, "checkout", "-b", "topic")
	commitFile(t, repo, "a.go")
	commitFile(t, repo, "b.go")
	runGit(t, repo, "push", "team/fork", "topic")
	forkTip := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	// The fork has b.go that the local branch drops for c.go; origin holds the
	// local tip, which the fallback would otherwise prefer.
	runGit(t, repo, "reset", "--hard", "HEAD~1")
	commitFile(t, repo, "c.go")
	runGit(t, repo, "push", "origin", "topic")
	runGit(t, repo, "config", "branch.topic.pushRemote", "team/fork")
	st := &branchStateStore{fakeStore: newFakeStore()}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{
		WorkspacePath: repo, DiffBaseRef: "refs/remotes/origin/main",
	}}
	want := headed(t, repo, domain.SessionBranchState{Branch: "topic", Commits: 2, RemoteBranch: "team/fork/topic", RemoteHead: forkTip, Unpushed: 1, RemoteAhead: 1, Base: "main", BaseRef: "origin/main"})
	if got := reconcileOne(t, st, "ao-1"); got == nil || *got != want {
		t.Fatalf("branch state = %+v, want %+v", got, want)
	}
}

func TestBranchRemoteRef(t *testing.T) {
	const local, other = "1111", "2222"
	all := map[string]string{"origin": "o", "upstream": "u", "fork": "f", "a": "a", "zeta": "z", "beta": "b", "team/fork": "t"}
	tests := []struct {
		name       string
		branch     string
		shas       map[string]string
		push       string
		remotes    map[string]string // nil: the read fails
		wantRemote string
		wantOK     bool
	}{
		{name: "not on any remote", branch: "feat/x", shas: map[string]string{"refs/heads/feat/x": local}, remotes: all, wantOK: true},
		{name: "only on a non-origin remote", branch: "feat/x", shas: map[string]string{"refs/remotes/upstream/feat/x": other}, remotes: all, wantRemote: "upstream", wantOK: true},
		{name: "configured push remote wins", branch: "feat/x", push: "fork", shas: map[string]string{"refs/remotes/origin/feat/x": local, "refs/remotes/fork/feat/x": other}, remotes: all, wantRemote: "fork", wantOK: true},
		{name: "configured remote without the branch falls back", branch: "feat/x", push: "fork", shas: map[string]string{"refs/remotes/upstream/feat/x": other}, remotes: all, wantRemote: "upstream", wantOK: true},
		{name: "remote at the local tip first", branch: "feat/x", shas: map[string]string{"refs/remotes/origin/feat/x": other, "refs/remotes/upstream/feat/x": local}, remotes: all, wantRemote: "upstream", wantOK: true},
		{name: "then origin", branch: "feat/x", shas: map[string]string{"refs/remotes/origin/feat/x": other, "refs/remotes/a/feat/x": other}, remotes: all, wantRemote: "origin", wantOK: true},
		{name: "then by name", branch: "feat/x", shas: map[string]string{"refs/remotes/zeta/feat/x": other, "refs/remotes/beta/feat/x": other}, remotes: all, wantRemote: "beta", wantOK: true},
		// Another session's branch feat/x in the same repository is not branch x.
		{name: "a longer branch name is not this branch", branch: "feat/x", shas: map[string]string{"refs/remotes/origin/feat/feat/x": local}, remotes: all, wantOK: true},
		{name: "a deeper ref is not a shorter branch", branch: "x", shas: map[string]string{"refs/remotes/origin/feat/x": local}, remotes: all, wantOK: true},
		// Remote team/fork's branch topic reads like a remote "team" with fork/topic.
		{name: "a slash-named remote's ref is not its first segment's", branch: "fork/topic", shas: map[string]string{"refs/remotes/team/fork/topic": local}, remotes: all, wantOK: true},
		{name: "a ref of no configured remote does not count", branch: "feat/x", shas: map[string]string{"refs/remotes/gone/feat/x": local, "refs/remotes/upstream/feat/x": other}, remotes: all, wantRemote: "upstream", wantOK: true},
		{name: "a configured push remote with a slash in its name", branch: "topic", push: "team/fork", shas: map[string]string{"refs/remotes/origin/topic": local, "refs/remotes/team/fork/topic": other}, remotes: all, wantRemote: "team/fork", wantOK: true},
		{name: "a slash-named remote found by fallback", branch: "topic", shas: map[string]string{"refs/remotes/team/fork/topic": local}, remotes: all, wantRemote: "team/fork", wantOK: true},
		{name: "unknown when the remotes cannot be read", branch: "feat/x", shas: map[string]string{"refs/remotes/upstream/feat/x": local}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tips := refTips{shas: tt.shas, pushRemotes: map[string]string{}}
			if tt.push != "" {
				tips.pushRemotes["refs/heads/"+tt.branch] = tt.push
			}
			remotes := func() (map[string]string, bool) { return tt.remotes, tt.remotes != nil }
			remote, ref, ok := branchRemoteRef(tt.branch, local, tips, remotes)
			if ok != tt.wantOK {
				t.Fatalf("ok = %v, want %v", ok, tt.wantOK)
			}
			if remote != tt.wantRemote {
				t.Fatalf("remote = %q, want %q", remote, tt.wantRemote)
			}
			wantRef := ""
			if tt.wantRemote != "" {
				wantRef = "refs/remotes/" + tt.wantRemote + "/" + tt.branch
			}
			if ref != wantRef {
				t.Fatalf("ref = %q, want %q", ref, wantRef)
			}
		})
	}
}
