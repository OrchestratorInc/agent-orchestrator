package session

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// The move carries every repository of a workspace, so a file in one whose
// checkout lies outside the project's folder is not a local file to copy.
func TestMoveLocalFilesLeavesOutWorkspaceRepositories(t *testing.T) {
	c := newComputer(t, newOrigins(t))
	c.start("ws-1", "ao/ws-1/root", false)

	dir := t.TempDir()
	source, outside := filepath.Join(dir, "elsewhere"), filepath.Join(dir, "notes", "spec.md")
	for _, folder := range []string{source, filepath.Dir(outside)} {
		if err := os.MkdirAll(folder, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	moveWrite(t, filepath.Join(source, "main.go"), "package main\n")
	moveWrite(t, outside, "# spec\n")
	c.repos = append(c.repos, domain.WorkspaceRepoRecord{Name: "elsewhere", RelativePath: "elsewhere", SourcePath: source, GitStatus: domain.GitStatusReady})
	c.svc = NewWithDeps(Deps{Manager: c.fc, Store: workspaceStore{moveStore{fakeStore: c.st}, c.repos}})

	rec := c.st.sessions["ws-1"]
	rec.Metadata.Prompt = "Read " + outside + " and " + filepath.Join(source, "main.go")
	c.st.sessions["ws-1"] = rec

	got, err := c.svc.MoveLocalFiles(context.Background(), "ws-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Files) != 1 || filepath.Base(got.Files[0].Path) != "spec.md" {
		t.Fatalf("files = %+v, want only spec.md", got.Files)
	}
}
