package session

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func listedPaths(t *testing.T, svc *Service, id domain.SessionID) ([]string, map[string]WorkspaceFileSummary, bool) {
	t.Helper()
	files, err := svc.ListWorkspaceFiles(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	byPath := map[string]WorkspaceFileSummary{}
	for _, file := range files.Files {
		byPath[file.Path] = file
		if file.Status != WorkspaceFileDeleted {
			paths = append(paths, file.Path)
		}
	}
	slices.Sort(paths)
	return paths, byPath, files.Truncated
}

func TestListWorkspaceFilePathsMatchesFullListWithoutDeletions(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "docs/old.md", "old\n")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-q", "-m", "old")
	writeWorkspaceFile(t, repo, "README.md", "changed\n")
	writeWorkspaceFile(t, repo, "notes/new.txt", "untracked\n")
	writeWorkspaceFile(t, repo, "node_modules/pkg/index.js", "ignored\n")
	runGit(t, repo, "rm", "-q", "docs/old.md")
	if err := os.Remove(filepath.Join(repo, "src", "app.go")); err != nil {
		t.Fatal(err)
	}
	svc := workspaceReviewService(t, repo)

	got, err := svc.ListWorkspaceFilePaths(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	want, _, truncated := listedPaths(t, svc, "ao-1")
	if !slices.Equal(got.Paths, want) || got.Truncated != truncated {
		t.Fatalf("paths = %v truncated=%v, want %v truncated=%v", got.Paths, got.Truncated, want, truncated)
	}
	if !slices.Contains(got.Paths, "notes/new.txt") || slices.Contains(got.Paths, "src/app.go") || slices.Contains(got.Paths, "docs/old.md") || slices.Contains(got.Paths, "node_modules/pkg/index.js") {
		t.Fatalf("paths = %v, want the untracked file and neither the deleted nor the ignored ones", got.Paths)
	}
	for _, deleted := range []string{"src/app.go", "docs/old.md"} {
		search, err := svc.SearchWorkspaceFiles(context.Background(), "ao-1", deleted, "", 10)
		if err != nil {
			t.Fatal(err)
		}
		if len(search.Results) != 1 || search.Results[0].Status != WorkspaceFileDeleted {
			t.Fatalf("search %q = %#v, want its deleted row", deleted, search.Results)
		}
	}
}

func TestListWorkspaceFilePathsListsPastTheFileBrowserCap(t *testing.T) {
	repo := newWorkspaceRepo(t)
	for i := 0; i < maxWorkspaceFiles+20; i++ {
		writeWorkspaceFile(t, repo, fmt.Sprintf("many/file-%05d.txt", i), "x\n")
	}
	writeWorkspaceFile(t, repo, "zz/late.txt", "x\n")
	svc := workspaceReviewService(t, repo)

	got, err := svc.ListWorkspaceFilePaths(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}
	if got.Truncated || len(got.Paths) != maxWorkspaceFiles+24 || !slices.Contains(got.Paths, "zz/late.txt") {
		t.Fatalf("truncated=%v len=%d, want every visible file", got.Truncated, len(got.Paths))
	}
	search, err := svc.SearchWorkspaceFiles(context.Background(), "ao-1", "zz/late", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(search.Results) != 1 || search.Truncated {
		t.Fatalf("search = %#v, want the file past the file browser cap", search)
	}
}

func TestWorkspaceSourcePathsKeepsChangedFilesWhenCapped(t *testing.T) {
	repo := newWorkspaceRepo(t)
	for i := 0; i < 20; i++ {
		writeWorkspaceFile(t, repo, fmt.Sprintf("many/file-%02d.txt", i), "x\n")
	}
	writeWorkspaceFile(t, repo, "zz/late.txt", "before\n")
	runGit(t, repo, "add", ".")
	runGit(t, repo, "commit", "-q", "-m", "many")
	writeWorkspaceFile(t, repo, "zz/late.txt", "after\n")
	svc := workspaceReviewService(t, repo)
	_, sources, _, err := svc.workspacePathSources(context.Background(), "ao-1")
	if err != nil {
		t.Fatal(err)
	}

	paths, truncated, err := svc.workspaceSourcePaths(context.Background(), "ao-1", sources, 10, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !truncated || len(paths) != 10 || !slices.Contains(paths, "zz/late.txt") {
		t.Fatalf("paths = %v truncated=%v, want 10 paths that keep the changed file", paths, truncated)
	}
}

func TestListWorkspaceFilePathsPrefixesWorkspaceChildRepos(t *testing.T) {
	root := newWorkspaceRepo(t)
	rootBase := strings.TrimSpace(runGit(t, root, "rev-parse", "HEAD"))
	alpha := workspaceChildRepo(t, root, "alpha", "package alpha\n")
	alphaBase := strings.TrimSpace(runGit(t, alpha, "rev-parse", "HEAD"))
	writeWorkspaceFile(t, alpha, "service.go", "package alpha\n\nfunc Changed() {}\n")
	writeWorkspaceFile(t, alpha, "added.txt", "new\n")
	st := newFakeStore()
	st.projects["ws"] = domain.ProjectRecord{ID: "ws", Kind: domain.ProjectKindWorkspace}
	st.sessions["ws-1"] = domain.SessionRecord{ID: "ws-1", ProjectID: "ws", Metadata: domain.SessionMetadata{WorkspacePath: root}}
	st.worktrees["ws-1"] = []domain.SessionWorktreeRecord{
		{SessionID: "ws-1", RepoName: domain.RootWorkspaceRepoName, WorktreePath: root, BaseSHA: rootBase},
		{SessionID: "ws-1", RepoName: "alpha", WorktreePath: alpha, BaseSHA: alphaBase},
	}
	svc := &Service{store: st}

	got, err := svc.ListWorkspaceFilePaths(context.Background(), "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	want, byPath, _ := listedPaths(t, svc, "ws-1")
	if !slices.Equal(got.Paths, want) || !slices.Contains(got.Paths, "alpha/service.go") || !slices.Contains(got.Paths, "README.md") {
		t.Fatalf("paths = %v, want %v", got.Paths, want)
	}

	search, err := svc.SearchWorkspaceFiles(context.Background(), "ws-1", "alpha/", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(search.Results) != 2 {
		t.Fatalf("search results = %#v, want both alpha files", search.Results)
	}
	for _, result := range search.Results {
		full := byPath[result.Path]
		if result.Status != full.Status || result.Size != full.Size || result.Binary != full.Binary || result.FileFingerprint != full.FileFingerprint {
			t.Fatalf("search result %#v differs from the full list row %#v", result, full)
		}
	}

	_, sources, _, err := svc.workspacePathSources(context.Background(), "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	capped, truncated, err := svc.workspaceSourcePaths(context.Background(), "ws-1", sources, 2, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"alpha/added.txt", "alpha/service.go"}; !truncated || !slices.Equal(capped, want) {
		t.Fatalf("capped = %v truncated=%v, want the child repo's changed files %v", capped, truncated, want)
	}
}

func TestWorkspacePathSourceForSkipsAnEmptyRelativePath(t *testing.T) {
	sources := []workspacePathSource{{prefix: ""}, {prefix: "a"}, {prefix: "a/b"}}
	if source, rel, ok := workspacePathSourceFor(sources, "a/b/"); !ok || source.prefix != "a" || rel != "b/" {
		t.Fatalf("nested repo entry = %q %q %v, want source a and b/", source.prefix, rel, ok)
	}
	if source, rel, ok := workspacePathSourceFor(sources, "a/b/x.go"); !ok || source.prefix != "a/b" || rel != "x.go" {
		t.Fatalf("nested repo file = %q %q %v, want source a/b and x.go", source.prefix, rel, ok)
	}
}

func TestSearchWorkspaceFilesMatchesFullListDetails(t *testing.T) {
	repo := newWorkspaceRepo(t)
	writeWorkspaceFile(t, repo, "src/app.go", "package main\n\nfunc main() {}\n")
	writeWorkspaceFile(t, repo, "src/image.bin", "\x00\x01\x02")
	writeWorkspaceFile(t, repo, "src/new.go", "package main\n")
	svc := workspaceReviewService(t, repo)

	search, err := svc.SearchWorkspaceFiles(context.Background(), "ao-1", "src/", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	_, byPath, _ := listedPaths(t, svc, "ao-1")
	if len(search.Results) != 3 {
		t.Fatalf("search results = %#v, want three src files", search.Results)
	}
	for _, result := range search.Results {
		full := byPath[result.Path]
		if result.Status != full.Status || result.Size != full.Size || result.Binary != full.Binary || result.FileFingerprint != full.FileFingerprint {
			t.Fatalf("search result %#v differs from the full list row %#v", result, full)
		}
	}
}

func TestListWorkspaceFilePathsScratch(t *testing.T) {
	root := t.TempDir()
	writeWorkspaceFile(t, root, "a.txt", "a\n")
	writeWorkspaceFile(t, root, "nested/b.txt", "b\n")
	st := newFakeStore()
	st.projects["scratch"] = domain.ProjectRecord{ID: "scratch", Kind: domain.ProjectKindScratch}
	st.sessions["scratch-1"] = domain.SessionRecord{ID: "scratch-1", ProjectID: "scratch", Metadata: domain.SessionMetadata{WorkspacePath: root}}
	svc := &Service{store: st}

	got, err := svc.ListWorkspaceFilePaths(context.Background(), "scratch-1")
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"a.txt", "nested/b.txt"}; !slices.Equal(got.Paths, want) {
		t.Fatalf("paths = %v, want %v", got.Paths, want)
	}
	search, err := svc.SearchWorkspaceFiles(context.Background(), "scratch-1", "b.txt", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(search.Results) != 1 || search.Results[0].Path != "nested/b.txt" || search.Results[0].FileFingerprint == "" {
		t.Fatalf("scratch search = %#v", search.Results)
	}
}

func TestWorkspaceProjectListingsWithMovedChild(t *testing.T) {
	root := newWorkspaceRepo(t)
	owner := newWorkspaceRepo(t)
	missing := filepath.Join(root, "moved")
	runGit(t, owner, "worktree", "add", "--detach", missing, "HEAD")
	if err := os.Rename(owner, filepath.Join(t.TempDir(), "relocated")); err != nil {
		t.Fatal(err)
	}
	child := workspaceChildRepo(t, root, "healthy", "package healthy\n")
	writeWorkspaceFile(t, child, "change.txt", "untracked\n")
	st := newFakeStore()
	st.projects["ws"] = domain.ProjectRecord{ID: "ws", Kind: domain.ProjectKindWorkspace}
	st.sessions["ws-1"] = domain.SessionRecord{ID: "ws-1", ProjectID: "ws", Metadata: domain.SessionMetadata{WorkspacePath: root}}
	st.worktrees["ws-1"] = []domain.SessionWorktreeRecord{
		{RepoName: domain.RootWorkspaceRepoName, WorktreePath: root},
		{RepoName: "moved", WorktreePath: missing},
		{RepoName: "healthy", WorktreePath: child},
	}
	svc := &Service{store: st}
	ctx := context.Background()
	wantPaths := []string{".gitignore", "README.md", "healthy/change.txt", "healthy/service.go", "src/app.go"}
	t.Run("files", func(t *testing.T) {
		files, err := svc.ListWorkspaceFiles(ctx, "ws-1")
		if err != nil {
			t.Fatal(err)
		}
		var paths []string
		for _, file := range files.Files {
			paths = append(paths, file.Path)
		}
		if !slices.Equal(paths, wantPaths) {
			t.Fatalf("files = %v, want %v", paths, wantPaths)
		}
		if !files.Degraded || files.DegradedCode != "WORKSPACE_CHILD_REPO_UNAVAILABLE" || len(files.Sections.Uncommitted) != 1 || files.Sections.Uncommitted[0].Path != "healthy/change.txt" {
			t.Fatalf("unexpected partial files: %+v", files)
		}
	})
	t.Run("manifest", func(t *testing.T) {
		manifest, err := svc.GetWorkspaceManifest(ctx, "ws-1")
		if err != nil {
			t.Fatal(err)
		}
		if !manifest.Degraded || manifest.DegradedCode != "WORKSPACE_CHILD_REPO_UNAVAILABLE" || len(manifest.Sections.Uncommitted) != 1 || manifest.Sections.Uncommitted[0].Path != "healthy/change.txt" {
			t.Fatalf("unexpected partial manifest: %+v", manifest)
		}
	})
	t.Run("paths", func(t *testing.T) {
		paths, err := svc.ListWorkspaceFilePaths(ctx, "ws-1")
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(paths.Paths, wantPaths) {
			t.Fatalf("unexpected paths: %v", paths.Paths)
		}
	})
	t.Run("tree", func(t *testing.T) {
		tree, err := svc.ListWorkspaceTree(ctx, "ws-1", "")
		if err != nil {
			t.Fatal(err)
		}
		entries := map[string]WorkspaceTreeEntry{}
		for _, entry := range tree.Entries {
			entries[entry.Path] = entry
		}
		if _, stale := entries["moved"]; stale || entries["healthy"].Type != WorkspaceTreeDir || entries["README.md"].Type != WorkspaceTreeFile {
			t.Fatalf("unexpected root tree: %+v", entries)
		}
		if _, err := svc.ListWorkspaceTree(ctx, "ws-1", "moved"); !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
			t.Fatalf("direct child read = %v, want missing repository", err)
		}
	})
	t.Run("unexpected child error", func(t *testing.T) {
		writeWorkspaceFile(t, child, ".git/index", "broken index")
		_, err := (&Service{store: st}).ListWorkspaceFiles(ctx, "ws-1")
		if err == nil || errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
			t.Fatalf("invalid index reported as missing or healthy: %v", err)
		}
	})
	t.Run("all children unavailable", func(t *testing.T) {
		st.worktrees["ws-1"] = []domain.SessionWorktreeRecord{{RepoName: "moved", WorktreePath: missing}}
		_, err := svc.ListWorkspaceFiles(ctx, "ws-1")
		if !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
			t.Fatalf("got %v, want missing repository", err)
		}
	})
	t.Run("unavailable primary", func(t *testing.T) {
		if err := os.Rename(filepath.Join(root, ".git"), filepath.Join(t.TempDir(), "metadata")); err != nil {
			t.Fatal(err)
		}
		st.worktrees["ws-1"] = []domain.SessionWorktreeRecord{
			{RepoName: domain.RootWorkspaceRepoName, WorktreePath: root},
			{RepoName: "healthy", WorktreePath: child},
		}
		_, err := svc.ListWorkspaceFiles(ctx, "ws-1")
		if !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
			t.Fatalf("got %v, want missing repository", err)
		}
	})
}

func TestWorkspaceRepoUnavailablePreservesUnreadableGitFile(t *testing.T) {
	root := t.TempDir()
	marker := filepath.Join(root, ".git")
	if err := os.WriteFile(marker, []byte("gitdir: metadata\n"), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := os.ReadFile(marker); err == nil {
		t.Skip("permissions do not prevent this process from reading the Git file")
	} else if !os.IsPermission(err) {
		t.Fatal(err)
	}
	if workspaceRepoUnavailable(root) {
		t.Fatal("unreadable .git file classified as missing")
	}
}

func TestWorkspaceListingsIncludeSkippedRegisteredChildren(t *testing.T) {
	root := newWorkspaceRepo(t)
	child := workspaceChildRepo(t, root, "healthy", "package healthy\n")
	writeWorkspaceFile(t, root, "missing/notes.txt", "keep\n")
	st := newFakeStore()
	st.projects["ws"] = domain.ProjectRecord{ID: "ws", Kind: domain.ProjectKindWorkspace}
	st.sessions["ws-1"] = domain.SessionRecord{ID: "ws-1", ProjectID: "ws", Metadata: domain.SessionMetadata{WorkspacePath: root}}
	st.worktrees["ws-1"] = []domain.SessionWorktreeRecord{
		{RepoName: domain.RootWorkspaceRepoName, WorktreePath: root},
		{RepoName: "healthy", WorktreePath: child},
	}
	store := &workspaceClaimStore{fakeStore: st, repos: []domain.WorkspaceRepoRecord{
		{Name: "missing", RelativePath: "missing", GitStatus: domain.GitStatusReady},
		{Name: "healthy", RelativePath: "healthy", GitStatus: domain.GitStatusReady},
	}}
	svc := &Service{store: store}
	ctx := context.Background()
	files, err := svc.ListWorkspaceFiles(ctx, "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	if !files.Degraded || files.DegradedCode != workspaceChildRepoUnavailable {
		t.Fatalf("missing skipped-child warning: %+v", files)
	}
	manifest, err := svc.GetWorkspaceManifest(ctx, "ws-1")
	if err != nil || !manifest.Degraded || manifest.DegradedCode != workspaceChildRepoUnavailable {
		t.Fatalf("manifest = %+v, %v", manifest, err)
	}
	paths, err := svc.ListWorkspaceFilePaths(ctx, "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	if slices.Contains(paths.Paths, "missing/notes.txt") {
		t.Fatal("skipped-child note was adopted by the root inventory")
	}
	tree, err := svc.ListWorkspaceTree(ctx, "ws-1", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range tree.Entries {
		if entry.Path == "missing" {
			t.Fatal("skipped child was exposed as a root directory")
		}
	}
	if _, err := svc.ListWorkspaceTree(ctx, "ws-1", "missing"); !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
		t.Fatalf("direct skipped-child tree = %v", err)
	}
	if _, err := svc.GetWorkspaceFile(ctx, "ws-1", "missing/notes.txt", ""); !errors.Is(err, ports.ErrWorkspaceRepoUnavailable) {
		t.Fatalf("direct skipped-child file = %v", err)
	}
}
