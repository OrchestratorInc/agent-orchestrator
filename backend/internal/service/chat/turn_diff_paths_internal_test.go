package chat

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestPathOutsideSession(t *testing.T) {
	workspace := t.TempDir()
	artifacts := t.TempDir()
	memory := t.TempDir()
	elsewhere := t.TempDir()
	// The worktree reached through a symlink still owns its files.
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(workspace, link); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	// A link inside the worktree that points out of it.
	if err := os.Symlink(elsewhere, filepath.Join(workspace, "external")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(elsewhere, "shared.go"), []byte("package x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// A link outside the worktree into a nested worktree directory, so a ".."
	// after it lands back inside the worktree, not beside the link.
	if err := os.MkdirAll(filepath.Join(workspace, "src", "deep"), 0o755); err != nil {
		t.Fatal(err)
	}
	aliasDir := t.TempDir()
	if err := os.Symlink(filepath.Join(workspace, "src", "deep"), filepath.Join(aliasDir, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, filepath.Join(memory, "escape")); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, workspace, path string
		memoryDirs            []string
		want                  bool
	}{
		{"relative", workspace, "src/a.go", nil, false},
		{"inside", workspace, filepath.Join(workspace, "src", "a.go"), nil, false},
		{"worktree root", workspace, workspace, nil, false},
		{"through a symlink", workspace, filepath.Join(link, "src", "gone.go"), nil, false},
		// A deleted file whose parent directories went with it, reported
		// through the other spelling of the worktree.
		{"deleted directory through a symlink", workspace, filepath.Join(link, "removed", "nested", "gone.go"), nil, false},
		{"deleted directory with the root through a symlink", link, filepath.Join(workspace, "removed", "nested", "gone.go"), nil, false},
		{"artifact", workspace, filepath.Join(artifacts, "report.html"), nil, false},
		{"allowed memory file", workspace, filepath.Join(memory, "MEMORY.md"), []string{memory}, false},
		{"escape through symlink in memory root", workspace, filepath.Join(memory, "escape", "shared.go"), []string{memory}, true},
		{"outside", workspace, filepath.Join(elsewhere, "memory", "MEMORY.md"), []string{memory}, true},
		{"through an outward link", workspace, filepath.Join(workspace, "external", "shared.go"), nil, true},
		{"new file through an outward link", workspace, filepath.Join(workspace, "external", "new.go"), nil, true},
		// Concatenated, not filepath.Join, which would collapse the ".." first.
		{"parent of a link into the worktree", workspace, aliasDir + "/link/../app.go", nil, false},
		{"parent of a link out of the worktree", workspace, workspace + "/external/../app.go", nil, true},
		{"sibling with a shared prefix", workspace, workspace + "-other/a.go", nil, true},
		{"unknown worktree", "", filepath.Join(elsewhere, "a.go"), nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := pathOutsideSession(tc.workspace, artifacts, tc.memoryDirs, tc.path); got != tc.want {
				t.Errorf("pathOutsideSession(%q) = %v, want %v", tc.path, got, tc.want)
			}
		})
	}
}

func TestDeriveTurnDiffOutsideWorkspace(t *testing.T) {
	workspace := t.TempDir()
	artifacts := t.TempDir()
	memory := t.TempDir()
	elsewhere := t.TempDir()
	memFile := filepath.Join(memory, "MEMORY.md")
	outsideFile := filepath.Join(elsewhere, "secret.md")

	turns := []domain.ConversationTurn{{
		ID: "turn-1",
		Diff: &domain.ConversationTurnDiff{
			Files: []domain.ConversationDiffFile{
				{Path: "src/a.go", Status: "modified", OutsideWorkspace: false},
				{Path: memFile, Status: "modified", OutsideWorkspace: true},
				{Path: outsideFile, Status: "added", OutsideWorkspace: true},
			},
		},
	}}

	loads := 0
	got := deriveTurnDiffOutsideWorkspace(turns, workspace, artifacts, func() []string {
		loads++
		return []string{memory}
	})
	if loads != 1 {
		t.Fatalf("memory root loader called %d times, want 1", loads)
	}
	files := got[0].Diff.Files
	if files[0].OutsideWorkspace {
		t.Errorf("relative file marked outside")
	}
	if files[1].OutsideWorkspace {
		t.Errorf("allowed memory file stayed marked outside")
	}
	if !files[2].OutsideWorkspace {
		t.Errorf("unrelated outside file was not kept outside")
	}
	if !turns[0].Diff.Files[1].OutsideWorkspace {
		t.Errorf("original turn slice was mutated")
	}

	loads = 0
	workspaceOnly := []domain.ConversationTurn{{
		ID: "turn-2",
		Diff: &domain.ConversationTurnDiff{
			Files: []domain.ConversationDiffFile{
				{Path: filepath.Join(workspace, "a.go"), Status: "modified"},
				{Path: filepath.Join(artifacts, "out.html"), Status: "added"},
			},
		},
	}}
	deriveTurnDiffOutsideWorkspace(workspaceOnly, workspace, artifacts, func() []string {
		loads++
		return []string{memory}
	})
	if loads != 0 {
		t.Errorf("memory root loader called %d times for in-session files, want 0", loads)
	}
}
