package session

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func expandedContextFixture() ([]string, []string) {
	before := make([]string, 160)
	for i := range before {
		before[i] = fmt.Sprintf("unique row %d", i+1)
	}
	after := append([]string(nil), before...)
	after[59], after[119] = "replacement 60", "replacement 120"
	return before, after
}

func contextReference(side string, start, end int, lines []string) ports.ChatFileReference {
	ref := ports.ChatFileReference{ID: "expanded", SessionID: "ao-1", Path: "README.md", Source: ports.ChatFileReferenceSource{Kind: "workspace"}, Scope: "combined", Side: side, EndSide: side, Line: start, EndLine: end}
	for n := start; n <= end; n++ {
		ref.Lines = append(ref.Lines, ports.ChatFileReferenceLine{Kind: "context", Side: side, OldNo: intPointer(n), NewNo: intPointer(n), Text: lines[n-1]})
	}
	return ref
}

func TestFileReferenceExpandedContextAcrossSourceBoundaries(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "remote", "add", "origin", "https://example.test/acme/repo.git")
	before, after := expandedContextFixture()
	writeWorkspaceFile(t, repo, "README.md", strings.Join(before, "\n")) // No final newline.
	runGit(t, repo, "add", "README.md")
	runGit(t, repo, "commit", "-m", "expanded context base")
	base := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	runGit(t, repo, "branch", "-M", "main")
	runGit(t, repo, "switch", "-c", "session")
	writeWorkspaceFile(t, repo, "README.md", strings.Join(after, "\n"))
	svc := checkedOutSelectionService(repo, base)
	check := func(t *testing.T, svc *Service, source ports.ChatFileReferenceSource, commit string) {
		t.Helper()
		for _, side := range []string{"old", "new"} {
			interval := [2]int{1, 3}
			if side == "new" {
				interval = [2]int{158, 160}
			}
			ref := contextReference(side, interval[0], interval[1], before)
			ref.Source, ref.CommitSHA = source, commit
			result, err := svc.ResolveFileReference(context.Background(), "ao-1", ref)
			if err != nil || result.State != "unchanged" || result.Line != interval[0] || result.EndLine != interval[1] {
				t.Fatalf("%s %s %v: %+v %v", source.Kind, side, interval, result, err)
			}
		}
	}
	check(t, svc, ports.ChatFileReferenceSource{Kind: "workspace"}, "")
	runGit(t, repo, "add", "README.md")
	runGit(t, repo, "commit", "-m", "expanded context changes")
	head := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	check(t, svc, ports.ChatFileReferenceSource{Kind: "workspace"}, head)
	store := newFakeStore()
	store.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	store.prs["ao-1"] = []domain.PullRequest{{Number: 42, URL: "https://example.test/acme/repo/-/merge_requests/42", Provider: "gitlab", Host: "example.test", Repo: "acme/repo", BaseSHA: base, HeadSHA: head}}
	pr := ports.ChatFileReferenceSource{Kind: "pull_request", Number: 42, Snapshot: head}
	check(t, &Service{store: store}, pr, "")
	check(t, &Service{store: store}, pr, head)
	// A pinned commit/PR must ignore subsequent live changes.
	writeWorkspaceFile(t, repo, "README.md", "unrelated live contents\n")
	check(t, &Service{store: store}, pr, head)
}

func TestFileReferenceExpandedContextFollowsVerifiedRename(t *testing.T) {
	repo := newWorkspaceRepo(t)
	before, after := expandedContextFixture()
	writeWorkspaceFile(t, repo, "README.md", strings.Join(before, "\n"))
	runGit(t, repo, "add", "README.md")
	runGit(t, repo, "commit", "-m", "rename base")
	runGit(t, repo, "mv", "README.md", "RENAMED.md")
	writeWorkspaceFile(t, repo, "RENAMED.md", strings.Join(after, "\n"))
	for _, side := range []string{"old", "new"} {
		ref := contextReference(side, 1, 3, before)
		result, err := workspaceReviewService(t, repo).ResolveFileReference(context.Background(), "ao-1", ref)
		if err != nil || result.State != "moved" || result.Path != "RENAMED.md" || result.Reason != "renamed" || result.Line != 1 || result.EndLine != 3 {
			t.Fatalf("%s: %+v %v", side, result, err)
		}
		if ref.Path != "README.md" || *ref.Lines[0].NewNo != 1 {
			t.Fatal("rewrote historical identity")
		}
	}
}

func TestFileReferenceRevisionMemoizationIncludesPathAndSide(t *testing.T) {
	path := "original.ts"
	calls := map[string]int{}
	failure := errors.New("unavailable")
	read := memoizeFileReferenceRead(func() string { return path }, func(side WorkspaceFileBlobSide) (WorkspaceFileRevision, error) {
		calls[path+string(side)]++
		if path == "missing.ts" {
			return WorkspaceFileRevision{}, failure
		}
		return WorkspaceFileRevision{Exists: true, Content: path + string(side)}, nil
	})
	for _, name := range []string{"original.ts", "renamed.ts", "missing.ts", "original.ts"} {
		path = name
		for _, side := range []WorkspaceFileBlobSide{WorkspaceBlobBefore, WorkspaceBlobAfter} {
			for range 3 {
				revision, err := read(side)
				if name == "missing.ts" {
					if !errors.Is(err, failure) {
						t.Fatal(err)
					}
				} else if err != nil || revision.Content != name+string(side) {
					t.Fatalf("wrong cached revision: %+v %v", revision, err)
				}
			}
		}
	}
	for key, count := range calls {
		if count != 1 {
			t.Fatalf("%s read %d times", key, count)
		}
	}
}
