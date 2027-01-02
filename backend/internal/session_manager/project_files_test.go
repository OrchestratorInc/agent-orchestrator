package sessionmanager

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// A session keeps restoring a repo that was removed from its project: the
// worktree row's recorded source stands in for the gone registry row.
func TestRestoreRowsKeepARemovedReposSource(t *testing.T) {
	st := newFakeStore()
	project := domain.ProjectRecord{ID: "ao", Path: "/data/projects/ao", Kind: domain.ProjectKindWorkspace, RootManaged: true}
	st.workspaceRepo["ao"] = []domain.WorkspaceRepoRecord{{Name: "web", RelativePath: "web", SourcePath: "/src/web"}}
	m := &Manager{store: st}
	rec := domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Metadata: domain.SessionMetadata{WorkspaceRepoPath: "/data/projects/ao"}}
	rows := []domain.SessionWorktreeRecord{
		{SessionID: "ao-1", RepoName: domain.RootWorkspaceRepoName, WorktreePath: "/ws/ao-1", RepoPath: "/data/projects/ao"},
		{SessionID: "ao-1", RepoName: "web", WorktreePath: "/ws/ao-1/web"},
		{SessionID: "ao-1", RepoName: "api", WorktreePath: "/ws/ao-1/api", RepoPath: "/src/api"},
	}
	infos, err := m.sessionWorktreeRowsToRepoInfos(context.Background(), project, rec, rows)
	if err != nil {
		t.Fatalf("restore rows: %v", err)
	}
	if len(infos) != 3 || infos[2].RepoPath != "/src/api" || infos[2].RelativePath != "api" || infos[1].RepoPath != "/src/web" {
		t.Fatalf("infos = %+v, want api from its recorded source and web from the registry", infos)
	}
}

// REPOS.md is refreshed only in checkouts of the owned root. A session made
// before the project moved there is a checkout of the old root, whose own
// tracked REPOS.md must stay untouched.
func TestWriteProjectFilesSkipsCheckoutsOfTheOldRoot(t *testing.T) {
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Path: "/data/projects/ao", Kind: domain.ProjectKindWorkspace, RootManaged: true}
	oldDir, newDir := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(oldDir, domain.ProjectReposFileName), []byte("tracked"), 0o600); err != nil {
		t.Fatal(err)
	}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", WorkspaceLayout: domain.SessionWorkspaceLayoutNested,
		Metadata: domain.SessionMetadata{WorkspacePath: oldDir, WorkspaceRepoPath: "/code/ao"}}
	st.sessions["ao-2"] = domain.SessionRecord{ID: "ao-2", ProjectID: "ao", WorkspaceLayout: domain.SessionWorkspaceLayoutNested,
		Metadata: domain.SessionMetadata{WorkspacePath: newDir, WorkspaceRepoPath: "/data/projects/ao"}}
	m := &Manager{store: st, logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := m.WriteProjectFiles(context.Background(), "ao"); err != nil {
		t.Fatalf("WriteProjectFiles: %v", err)
	}
	if data, _ := os.ReadFile(filepath.Join(oldDir, domain.ProjectReposFileName)); string(data) != "tracked" {
		t.Fatalf("old root checkout REPOS.md = %q, want it untouched", data)
	}
	if _, err := os.Stat(filepath.Join(newDir, domain.ProjectReposFileName)); err != nil {
		t.Fatalf("owned root checkout has no REPOS.md: %v", err)
	}
}

// A nested session made fresh records no source checkout. Its git link says
// whether it is a worktree of the owned root, so a repo the user adds while it
// runs reaches its REPOS.md, and a worktree of another repo is left alone.
func TestWriteProjectFilesReachesFreshNestedSessionsByTheirGitLink(t *testing.T) {
	root := t.TempDir()
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Path: root, Kind: domain.ProjectKindWorkspace, RootManaged: true}
	st.workspaceRepo["ao"] = []domain.WorkspaceRepoRecord{{Name: "gritgirl", RelativePath: "gritgirl", RepoOriginURL: "https://example.com/gritgirl.git"}}
	ours, other, plain := t.TempDir(), t.TempDir(), t.TempDir()
	link := func(dir, gitdir string) {
		if err := os.WriteFile(filepath.Join(dir, ".git"), []byte("gitdir: "+gitdir+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	link(ours, filepath.Join(root, ".git", "worktrees", "ao-orchestrator"))
	link(other, filepath.Join(t.TempDir(), ".git", "worktrees", "ao-2"))
	for id, dir := range map[domain.SessionID]string{"ao-1": ours, "ao-2": other, "ao-3": plain} {
		st.sessions[id] = domain.SessionRecord{ID: id, ProjectID: "ao", WorkspaceLayout: domain.SessionWorkspaceLayoutNested,
			Metadata: domain.SessionMetadata{WorkspacePath: dir}}
	}
	m := &Manager{store: st, logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := m.WriteProjectFiles(context.Background(), "ao"); err != nil {
		t.Fatalf("WriteProjectFiles: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(ours, domain.ProjectReposFileName)); err != nil || !strings.Contains(string(data), "`gritgirl/`") {
		t.Fatalf("root worktree REPOS.md = %q, %v; want the added repo", data, err)
	}
	for _, dir := range []string{other, plain} {
		if _, err := os.Stat(filepath.Join(dir, domain.ProjectReposFileName)); err == nil {
			t.Fatalf("wrote REPOS.md into %s, which is not a worktree of the root", dir)
		}
	}
}

// A folder that missed a repo change while the daemon was down is current
// again after the boot refresh.
func TestRefreshReposFilesRewritesLiveSessionFolders(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	st := newFakeStore()
	st.projects["ao"] = domain.ProjectRecord{ID: "ao", Path: root, Kind: domain.ProjectKindWorkspace, RootManaged: true}
	st.workspaceRepo["ao"] = []domain.WorkspaceRepoRecord{{Name: "gritgirl", RelativePath: "gritgirl"}}
	if err := os.WriteFile(filepath.Join(dir, domain.ProjectReposFileName), []byte("There are no repos yet."), 0o600); err != nil {
		t.Fatal(err)
	}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindOrchestrator, WorkspaceLayout: domain.SessionWorkspaceLayoutNested,
		Metadata: domain.SessionMetadata{WorkspacePath: dir, WorkspaceRepoPath: root}}
	m := &Manager{store: st, logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := m.RefreshReposFiles(context.Background()); err != nil {
		t.Fatalf("RefreshReposFiles: %v", err)
	}
	if data, _ := os.ReadFile(filepath.Join(dir, domain.ProjectReposFileName)); !strings.Contains(string(data), "`gritgirl/`") {
		t.Fatalf("REPOS.md after the boot refresh = %q", data)
	}
}
