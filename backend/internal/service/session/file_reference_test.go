package session

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

func intPointer(n int) *int { return &n }

func TestFileReferenceResolvesViewerPRHeadSnapshot(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "remote", "add", "origin", "https://example.test/acme/repo.git")
	base := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	writeWorkspaceFile(t, repo, "README.md", "pull request\n")
	runGit(t, repo, "add", "README.md")
	runGit(t, repo, "commit", "-m", "pr source")
	head := strings.TrimSpace(runGit(t, repo, "rev-parse", "HEAD"))
	writeWorkspaceFile(t, repo, "README.md", "different workspace content\n")
	store := newFakeStore()
	store.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", Metadata: domain.SessionMetadata{WorkspacePath: repo}}
	store.prs["ao-1"] = []domain.PullRequest{{Number: 42, URL: "https://example.test/acme/repo/-/merge_requests/42", Provider: "gitlab", Host: "example.test", Repo: "acme/repo", BaseSHA: base, HeadSHA: head}}
	ref := ports.ChatFileReference{ID: "viewer-selection", SessionID: "ao-1", Path: "README.md", Source: ports.ChatFileReferenceSource{Kind: "pull_request", Number: 42, Snapshot: head}, Side: "file", EndSide: "file", Line: 1, EndLine: 1, Lines: []ports.ChatFileReferenceLine{{Kind: "context", Side: "file", NewNo: intPointer(1), OldNo: intPointer(1), Text: "pull request"}}}
	for _, snapshot := range []string{head, base + ":" + head} {
		t.Run(snapshot, func(t *testing.T) {
			ref.Source.Snapshot = snapshot
			result, err := (&Service{store: store}).ResolveFileReference(context.Background(), "ao-1", ref)
			if err != nil || result.State != "unchanged" {
				t.Fatalf("current PR snapshot rejected: %+v %v", result, err)
			}
			if ref.Lines[0].Text != "pull request" {
				t.Fatal("rewrote captured context")
			}
		})
	}
	for _, snapshot := range []string{"obsolete-head", base + ":obsolete-head", "wrong-base:" + head} {
		ref.Source.Snapshot = snapshot
		result, err := (&Service{store: store}).ResolveFileReference(context.Background(), "ao-1", ref)
		if err != nil || result.State != "unavailable" || result.Reason != "snapshot_changed" {
			t.Fatalf("obsolete snapshot accepted: %+v %v", result, err)
		}
	}
}

func TestFileReferenceFollowsOnlyGitReportedRename(t *testing.T) {
	repo := newWorkspaceRepo(t)
	runGit(t, repo, "mv", "README.md", "RENAMED.md")
	svc := workspaceReviewService(t, repo)
	ref := ports.ChatFileReference{ID: "rename", SessionID: "ao-1", Path: "README.md", Source: ports.ChatFileReferenceSource{Kind: "workspace"}, Scope: "combined", Side: "file", Line: 1, EndLine: 1, Lines: []ports.ChatFileReferenceLine{{Kind: "context", OldNo: intPointer(1), NewNo: intPointer(1), Text: "hello"}}}
	result, err := svc.ResolveFileReference(context.Background(), "ao-1", ref)
	if err != nil || result.State != "moved" || result.Path != "RENAMED.md" {
		t.Fatalf("rename %+v %v", result, err)
	}
	if ref.Path != "README.md" {
		t.Fatal("rewrote original path")
	}
	if err := os.RemoveAll(repo); err != nil {
		t.Fatal(err)
	}
	result, err = svc.ResolveFileReference(context.Background(), "ao-1", ref)
	if err != nil || result.State != "unavailable" {
		t.Fatalf("removed workspace %+v %v", result, err)
	}
}

func TestFileReferenceRejectsObsoletePRSnapshotBeforeReadingSource(t *testing.T) {
	store := newFakeStore()
	store.prs["ao-1"] = []domain.PullRequest{{Number: 7, URL: "https://github.com/example/repo/pull/7", BaseSHA: "base", HeadSHA: "new-head"}}
	ref := ports.ChatFileReference{ID: "pr", SessionID: "ao-1", Path: "a.ts", Source: ports.ChatFileReferenceSource{Kind: "pull_request", Number: 7, Snapshot: "base:old-head"}, Side: "file", Line: 1, EndLine: 1, Lines: []ports.ChatFileReferenceLine{{Kind: "context", OldNo: intPointer(1), NewNo: intPointer(1), Text: "captured();"}}}
	result, err := (&Service{store: store}).ResolveFileReference(context.Background(), "ao-1", ref)
	if err != nil || result.State != "unavailable" || result.Reason != "snapshot_changed" {
		t.Fatalf("result %+v %v", result, err)
	}
}

func TestFileReferenceFollowsGitRenameWithChangedSelection(t *testing.T) {
	for _, tt := range []struct{ name, content, reason string }{
		{name: "modified", content: "header\nmodified();\n"},
		{name: "ambiguous", content: "selected();\nmodified();\nselected();\n", reason: "ambiguous"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			repo := newWorkspaceRepo(t)
			padding := strings.Repeat("unchanged context padding padding\n", 20)
			if err := os.WriteFile(filepath.Join(repo, "README.md"), []byte("header\nselected();\n"+padding), 0600); err != nil {
				t.Fatal(err)
			}
			runGit(t, repo, "add", "README.md")
			runGit(t, repo, "commit", "-m", "selection fixture")
			runGit(t, repo, "mv", "README.md", "RENAMED.md")
			if err := os.WriteFile(filepath.Join(repo, "RENAMED.md"), []byte(tt.content+padding), 0600); err != nil {
				t.Fatal(err)
			}
			svc := workspaceReviewService(t, repo)
			manifest, err := svc.GetWorkspaceManifest(context.Background(), "ao-1")
			if err != nil {
				t.Fatal(err)
			}
			recognized := false
			for _, file := range manifest.Files {
				if file.Path == "RENAMED.md" && file.PreviousPath == "README.md" {
					recognized = true
				}
			}
			if !recognized {
				t.Fatal("fixture must establish the Git rename identity")
			}
			ref := ports.ChatFileReference{ID: "rename-changed", SessionID: "ao-1", Path: "README.md", Source: ports.ChatFileReferenceSource{Kind: "workspace"}, Scope: "combined", Side: "file", EndSide: "file", Line: 2, EndLine: 2, Lines: []ports.ChatFileReferenceLine{{Kind: "context", Side: "file", OldNo: intPointer(2), NewNo: intPointer(2), Text: "selected();"}}}
			result, err := svc.ResolveFileReference(context.Background(), "ao-1", ref)
			if err != nil || result.State != "changed" || result.Path != "RENAMED.md" || result.Reason != tt.reason {
				t.Fatalf("renamed selection: %+v, %v", result, err)
			}
			if result.Line != 0 || result.EndLine != 0 || result.OldLineOffset != 0 || result.NewLineOffset != 0 {
				t.Fatalf("changed selection must not provide a highlight range: %+v", result)
			}
			if ref.Path != "README.md" || ref.Line != 2 || ref.EndLine != 2 || ref.Lines[0].Text != "selected();" || *ref.Lines[0].NewNo != 2 {
				t.Fatal("rewrote captured reference")
			}
			if err := os.Remove(filepath.Join(repo, "RENAMED.md")); err != nil {
				t.Fatal(err)
			}
			result, err = svc.ResolveFileReference(context.Background(), "ao-1", ref)
			if err != nil || result.State != "unavailable" || result.Path != "" {
				t.Fatalf("deleted rename should not open: %+v, %v", result, err)
			}
		})
	}
}
