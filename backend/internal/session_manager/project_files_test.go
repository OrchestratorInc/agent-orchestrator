package sessionmanager

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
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
