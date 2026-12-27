package session

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/contract"
)

// conflictRepo returns a repo with main pushed to origin and a feature branch
// whose x.txt and y.txt differ from main's, plus the feature branch's tip.
func conflictRepo(t *testing.T, conflicting ...string) (repo, headSHA string) {
	t.Helper()
	repo = newPushableRepo(t)
	for _, name := range conflicting {
		writeWorkspaceFile(t, repo, name, "base\n")
		runGit(t, repo, "add", name)
	}
	runGit(t, repo, "commit", "-m", "add shared files")
	runGit(t, repo, "push", "origin", "main")
	runGit(t, repo, "checkout", "-b", "feat/x")
	for _, name := range conflicting {
		writeWorkspaceFile(t, repo, name, "branch side\n")
		runGit(t, repo, "add", name)
	}
	runGit(t, repo, "commit", "-m", "branch edits")
	headSHA = strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "checkout", "main")
	for _, name := range conflicting {
		writeWorkspaceFile(t, repo, name, "main side\n")
		runGit(t, repo, "add", name)
	}
	runGit(t, repo, "commit", "-m", "main edits")
	runGit(t, repo, "push", "origin", "main")
	runGit(t, repo, "checkout", "feat/x")
	return repo, headSHA
}

func TestPRConflictFilesNamesTheConflictingFilesSorted(t *testing.T) {
	repo, head := conflictRepo(t, "y.txt", "x.txt")
	svc := &Service{}
	got := svc.prConflictFiles(context.Background(), repo, domain.PullRequest{HeadSHA: head, TargetBranch: "main"})
	if want := []string{"x.txt", "y.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("conflict files = %v, want %v", got, want)
	}
}

func TestPRConflictFilesIsEmptyForACleanMerge(t *testing.T) {
	repo := newPushableRepo(t)
	runGit(t, repo, "checkout", "-b", "feat/x")
	commitFile(t, repo, "own.go")
	head := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "checkout", "main")
	commitFile(t, repo, "theirs.go")
	runGit(t, repo, "push", "origin", "main")
	runGit(t, repo, "checkout", "feat/x")

	got := (&Service{}).prConflictFiles(context.Background(), repo, domain.PullRequest{HeadSHA: head, TargetBranch: "main"})
	if len(got) != 0 {
		t.Fatalf("conflict files = %v, want none for a clean merge", got)
	}
}

// An answer that cannot be computed is "unknown", which must never read as a
// list of files.
func TestPRConflictFilesIsUnknownWhenACommitIsNotAvailableLocally(t *testing.T) {
	repo, head := conflictRepo(t, "x.txt")
	svc := &Service{}
	ctx := context.Background()
	for name, pr := range map[string]domain.PullRequest{
		"no head sha":    {TargetBranch: "main"},
		"head not local": {HeadSHA: strings.Repeat("a", 40), TargetBranch: "main"},
		"base not found": {HeadSHA: head, TargetBranch: "no-such-branch"},
	} {
		if got := svc.prConflictFiles(ctx, repo, pr); got != nil {
			t.Errorf("%s: conflict files = %v, want nil (unknown)", name, got)
		}
	}
	if got := svc.prConflictFiles(ctx, "", domain.PullRequest{HeadSHA: head, TargetBranch: "main"}); got != nil {
		t.Errorf("no workspace: conflict files = %v, want nil", got)
	}
}

// bloblessConflictClone returns a blobless clone of conflictRepo's x.txt
// conflict, whose remote still serves the missing blobs, and the head commit.
func bloblessConflictClone(t *testing.T) (clone, headSHA string) {
	t.Helper()
	repo, head := conflictRepo(t, "x.txt")
	runGit(t, repo, "push", "origin", "feat/x")
	remote := strings.TrimSpace(runGit(t, repo, "remote", "get-url", "origin"))
	runGit(t, remote, "config", "uploadpack.allowFilter", "true")
	url := filepath.ToSlash(remote)
	if !strings.HasPrefix(url, "/") {
		url = "/" + url
	}
	clone = filepath.Join(t.TempDir(), "clone")
	runGit(t, filepath.Dir(clone), "clone", "--quiet", "--filter=blob:none", "--no-checkout", "file://"+url, clone)
	if missingObjects(t, clone) == 0 {
		t.Fatal("the blobless clone has every object; the scenario needs missing blobs")
	}
	return clone, head
}

func missingObjects(t *testing.T, repo string) int {
	t.Helper()
	return strings.Count("\n"+runGit(t, repo, "rev-list", "--objects", "--missing=print", "--all"), "\n?")
}

// The preview is a local read: a partial clone's missing blobs stay missing
// rather than waiting on its remote, and the answer is unknown until they exist.
func TestPRConflictFilesNeverFetchesAPartialClonesMissingObjects(t *testing.T) {
	clone, head := bloblessConflictClone(t)
	missing := func() int { return missingObjects(t, clone) }
	before := missing()

	ctx := context.Background()
	svc := &Service{}
	pr := domain.PullRequest{HeadSHA: head, TargetBranch: "main"}
	if got := svc.prConflictFiles(ctx, clone, pr); got != nil {
		t.Fatalf("conflict files = %v, want nil (unknown) while blobs are missing", got)
	}
	if after := missing(); after != before {
		t.Fatalf("the preview fetched %d missing objects from the promisor remote", before-after)
	}

	if _, err := gitWorkspaceOutput(ctx, clone, "log", "--patch", "--all"); err != nil {
		t.Fatalf("an ordinary read should still fetch on demand: %v", err)
	}
	if n := missing(); n != 0 {
		t.Fatalf("%d objects still missing after an ordinary read", n)
	}
	if got, want := svc.prConflictFiles(ctx, clone, pr), []string{"x.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("conflict files = %v, want %v once the objects are local", got, want)
	}
}

func TestPRConflictFilesMergesOnlyOncePerPairOfCommits(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("counts git through a shell wrapper")
	}
	repo, head := conflictRepo(t, "x.txt")
	svc := &Service{}
	pr := domain.PullRequest{HeadSHA: head, TargetBranch: "main"}
	calls := countGitCalls(t)

	svc.prConflictFiles(context.Background(), repo, pr)
	first := calls()
	svc.prConflictFiles(context.Background(), repo, pr)
	second := calls() - first
	if second >= first {
		t.Fatalf("a repeat ran %d git processes, the first ran %d: the merge was not cached", second, first)
	}

	// A moved base is a new pair of commits and must be computed again: a base
	// lookup and a merge. The unchanged head is not checked again.
	runGit(t, repo, "checkout", "main")
	commitFile(t, repo, "later.go")
	runGit(t, repo, "push", "origin", "main")
	runGit(t, repo, "checkout", "feat/x")
	before := calls()
	svc.prConflictFiles(context.Background(), repo, pr)
	if n := calls() - before; n < 2 {
		t.Fatalf("a moved base ran %d git processes, want a fresh base lookup and merge (2)", n)
	}
}

func TestListPRSummariesNamesConflictFilesOnlyForAnOpenConflictingPR(t *testing.T) {
	repo, head := conflictRepo(t, "x.txt")
	st := newFakeStore()
	st.sessions["mer-1"] = domain.SessionRecord{ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	conflicting := domain.PullRequest{URL: "https://github.com/acme/repo/pull/1", SessionID: "mer-1", Number: 1, HeadSHA: head, TargetBranch: "main", Mergeability: domain.MergeConflicting}
	merged := domain.PullRequest{URL: "https://github.com/acme/repo/pull/2", SessionID: "mer-1", Number: 2, HeadSHA: head, TargetBranch: "main", Mergeability: domain.MergeConflicting, Merged: true}
	clean := domain.PullRequest{URL: "https://github.com/acme/repo/pull/3", SessionID: "mer-1", Number: 3, HeadSHA: head, TargetBranch: "main", Mergeability: domain.MergeMergeable}
	svc := &Service{store: &multiPRFakeStore{fakeStore: st, prs: []domain.PullRequest{conflicting, merged, clean}}}

	got, err := svc.ListPRSummaries(context.Background(), "mer-1")
	if err != nil {
		t.Fatal(err)
	}
	byNumber := map[int]PRSummary{}
	for _, pr := range got {
		byNumber[pr.Number] = pr
	}
	if files := byNumber[1].Mergeability.ConflictFiles; len(files) != 1 || files[0] != (contract.PullRequestConflictFile{Path: "x.txt"}) {
		t.Fatalf("open conflicting PR conflict files = %+v, want x.txt", files)
	}
	if files := byNumber[2].Mergeability.ConflictFiles; len(files) != 0 {
		t.Fatalf("merged PR conflict files = %+v, want none", files)
	}
	if files := byNumber[3].Mergeability.ConflictFiles; len(files) != 0 {
		t.Fatalf("mergeable PR conflict files = %+v, want none", files)
	}
}

func TestPRConflictFilesRepeatReadRunsNoGit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("counts git through a shell wrapper")
	}
	repo, head := conflictRepo(t, "x.txt")
	svc := &Service{}
	pr := domain.PullRequest{HeadSHA: head, TargetBranch: "main"}
	calls := countGitCalls(t)

	first := svc.prConflictFiles(context.Background(), repo, pr)
	if want := []string{"x.txt"}; !reflect.DeepEqual(first, want) {
		t.Fatalf("conflict files = %v, want %v", first, want)
	}
	before := calls()
	second := svc.prConflictFiles(context.Background(), repo, pr)
	if n := calls() - before; n != 0 {
		t.Fatalf("a repeat read ran %d git processes, want 0", n)
	}
	if !reflect.DeepEqual(second, first) {
		t.Fatalf("repeat read = %v, want %v", second, first)
	}
}

// Session workspaces are linked worktrees, whose refs live in the main
// repository's git directory.
func TestPRConflictFilesSeesABaseMovedFromAnotherWorktree(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("counts git through a shell wrapper")
	}
	repo, head := conflictRepo(t, "x.txt")
	worktree := filepath.Join(t.TempDir(), "wt")
	runGit(t, repo, "worktree", "add", "--detach", worktree, head)
	svc := &Service{}
	pr := domain.PullRequest{HeadSHA: head, TargetBranch: "main"}
	calls := countGitCalls(t)

	if got, want := svc.prConflictFiles(context.Background(), worktree, pr), []string{"x.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("conflict files = %v, want %v", got, want)
	}
	before := calls()
	svc.prConflictFiles(context.Background(), worktree, pr)
	if n := calls() - before; n != 0 {
		t.Fatalf("a repeat read in a linked worktree ran %d git processes, want 0", n)
	}

	// main takes the branch's side of x.txt, so the merge becomes clean.
	runGit(t, repo, "checkout", "main")
	writeWorkspaceFile(t, repo, "x.txt", "branch side\n")
	runGit(t, repo, "commit", "-am", "take the branch side")
	runGit(t, repo, "push", "origin", "main")

	before = calls()
	got := svc.prConflictFiles(context.Background(), worktree, pr)
	if calls()-before == 0 {
		t.Fatal("a moved base ran no git: the old base was reused")
	}
	if len(got) != 0 || got == nil {
		t.Fatalf("conflict files after the base took the branch side = %v, want none", got)
	}
}

func TestPRConflictFilesRechecksAMissingHeadOnlyAfterRefsMove(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("counts git through a shell wrapper")
	}
	repo, _ := conflictRepo(t, "x.txt")
	svc := &Service{}
	pr := domain.PullRequest{HeadSHA: strings.Repeat("a", 40), TargetBranch: "main"}
	calls := countGitCalls(t)

	if got := svc.prConflictFiles(context.Background(), repo, pr); got != nil {
		t.Fatalf("conflict files = %v, want nil (head not local)", got)
	}
	before := calls()
	svc.prConflictFiles(context.Background(), repo, pr)
	if n := calls() - before; n != 0 {
		t.Fatalf("a repeat read of a missing head ran %d git processes, want 0", n)
	}

	runGit(t, repo, "checkout", "main")
	commitFile(t, repo, "later.go")
	runGit(t, repo, "push", "origin", "main")
	before = calls()
	svc.prConflictFiles(context.Background(), repo, pr)
	if calls()-before == 0 {
		t.Fatal("after a ref moved, a missing head was not checked again")
	}
}

func TestPRConflictFilesRechecksAMissingHeadAfterABoundedWait(t *testing.T) {
	repo, _ := conflictRepo(t, "x.txt")
	other := t.TempDir()
	runGit(t, other, "clone", "-q", repo, ".")
	runGit(t, other, "config", "user.email", "ao@example.com")
	runGit(t, other, "config", "user.name", "AO Tests")
	runGit(t, other, "checkout", "-q", "-b", "from-elsewhere", "origin/main")
	commitFile(t, other, "elsewhere.go")
	head := strings.TrimSpace(runGit(t, other, "rev-parse", "HEAD"))
	sibling := filepath.Join(t.TempDir(), "sibling")
	runGit(t, repo, "worktree", "add", "-q", "--detach", sibling, "main")

	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	svc := &Service{}
	svc.conflicts.now = func() time.Time { return now }
	pr := domain.PullRequest{HeadSHA: head, TargetBranch: "main"}
	if got := svc.prConflictFiles(context.Background(), repo, pr); got != nil {
		t.Fatalf("conflict files = %v, want nil while the head is not local", got)
	}

	// The sibling worktree fetches the commit by URL: the objects arrive in the
	// shared store and only the sibling's own FETCH_HEAD changes.
	runGit(t, sibling, "fetch", "-q", other, "from-elsewhere")
	if got := svc.prConflictFiles(context.Background(), repo, pr); got != nil {
		t.Fatalf("conflict files within the recheck window = %v, want the remembered miss (nil)", got)
	}
	now = now.Add(conflictMissRecheck)
	if got := svc.prConflictFiles(context.Background(), repo, pr); got == nil {
		t.Fatal("after the recheck window the head was still reported missing")
	}
}

func TestPRConflictFilesNeverRemembersAGitThatCouldNotRun(t *testing.T) {
	repo, head := conflictRepo(t, "x.txt")
	svc := &Service{}
	pr := domain.PullRequest{HeadSHA: head, TargetBranch: "main"}
	path := os.Getenv("PATH")
	t.Setenv("PATH", t.TempDir())
	if got := svc.prConflictFiles(context.Background(), repo, pr); got != nil {
		t.Fatalf("conflict files without git = %v, want nil", got)
	}
	t.Setenv("PATH", path)
	if got, want := svc.prConflictFiles(context.Background(), repo, pr), []string{"x.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("conflict files once git runs again = %v, want %v", got, want)
	}
}

// Repairing the config changes no ref, so nothing may have been cached from
// the reads that failed with exit 128.
func TestPRConflictFilesNeverRemembersAFatalGitError(t *testing.T) {
	repo, head := conflictRepo(t, "x.txt")
	config := filepath.Join(repo, ".git", "config")
	good, err := os.ReadFile(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config, append(append([]byte{}, good...), []byte("[broken\n")...), 0o644); err != nil {
		t.Fatal(err)
	}
	svc := &Service{}
	pr := domain.PullRequest{HeadSHA: head, TargetBranch: "main"}
	if got := svc.prConflictFiles(context.Background(), repo, pr); got != nil {
		t.Fatalf("conflict files with a broken config = %v, want nil", got)
	}
	if err := os.WriteFile(config, good, 0o644); err != nil {
		t.Fatal(err)
	}
	if got, want := svc.prConflictFiles(context.Background(), repo, pr), []string{"x.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("conflict files once the config is repaired = %v, want %v", got, want)
	}
}

// On a filesystem with one-second modification times, two moves of a ref in
// the same second leave a loose ref the same size (41 bytes) and the same
// mtime. Git moves a ref by renaming a lock file over it, so the file is new.
func TestRefStampSeesARefMovedWithinOneMtimeTick(t *testing.T) {
	root := t.TempDir()
	ref := filepath.Join(root, ".git", "refs", "remotes", "origin", "main")
	if err := os.MkdirAll(filepath.Dir(ref), 0o755); err != nil {
		t.Fatal(err)
	}
	tick := time.Unix(1_700_000_000, 0)
	write := func(path, sha string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(sha+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, tick, tick); err != nil {
			t.Fatal(err)
		}
	}
	write(ref, strings.Repeat("a", 40))
	before, ok := refStamp(root, []string{"origin/main"})
	if !ok {
		t.Fatal("refStamp reported an unreadable layout")
	}
	write(ref+".lock", strings.Repeat("b", 40))
	if err := os.Rename(ref+".lock", ref); err != nil {
		t.Fatal(err)
	}
	if after, _ := refStamp(root, []string{"origin/main"}); after == before {
		t.Fatalf("stamp %q did not change when the ref moved", after)
	}
}
