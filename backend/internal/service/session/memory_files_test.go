package session

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func memoryFixture(t *testing.T) (*Service, string, string, string) {
	t.Helper()
	base := t.TempDir()
	projectRepo := filepath.Join(base, "repo")
	workspace := filepath.Join(base, "worktrees", "s")
	artifacts := filepath.Join(base, "artifacts", "s")
	claudeConfig := filepath.Join(base, "claude-config")
	projectMemory := filepath.Join(claudeConfig, "projects", claudeProjectKey(projectRepo), "memory")
	worktreeMemory := filepath.Join(claudeConfig, "projects", claudeProjectKey(workspace), "memory")
	otherProjectMemory := filepath.Join(claudeConfig, "projects", claudeProjectKey(filepath.Join(base, "other-repo")), "memory")

	for _, dir := range []string{projectRepo, workspace, artifacts, projectMemory, worktreeMemory, otherProjectMemory} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(projectMemory, "no-artifacts-use-repo.md"), []byte("# Rule\nUse repo.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktreeMemory, "worktree-note.md"), []byte("wt note\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(projectMemory), "transcript.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(otherProjectMemory, "secret.md"), []byte("other\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("CLAUDE_CONFIG_DIR", claudeConfig)

	st := newFakeStore()
	st.projects["proj-1"] = domain.ProjectRecord{
		ID:   "proj-1",
		Path: projectRepo,
	}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj-1",
		Metadata:  domain.SessionMetadata{WorkspacePath: workspace, ArtifactDir: artifacts},
	}
	return &Service{store: st}, projectMemory, worktreeMemory, claudeConfig
}

func TestResolveWorkspacePathClassifiesMemoryFiles(t *testing.T) {
	svc, projectMemory, worktreeMemory, claudeConfig := memoryFixture(t)
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "escape.md"), []byte("secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(projectMemory, "escape-link")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	cases := []struct {
		name     string
		path     string
		wantKind WorkspacePathKind
		wantPath string
	}{
		{"project-level memory file", filepath.Join(projectMemory, "no-artifacts-use-repo.md"), WorkspacePathKindMemory, "no-artifacts-use-repo.md"},
		{"worktree-level memory file", filepath.Join(worktreeMemory, "worktree-note.md"), WorkspacePathKindMemory, "worktree-note.md"},
		{"transcript outside memory subdir", filepath.Join(filepath.Dir(projectMemory), "transcript.jsonl"), WorkspacePathKindOutside, ""},
		{"other project's memory file", filepath.Join(claudeConfig, "projects", claudeProjectKey(filepath.Join(filepath.Dir(claudeConfig), "other-repo")), "memory", "secret.md"), WorkspacePathKindOutside, ""},
		{"symlink escaping memory dir", filepath.Join(projectMemory, "escape-link", "escape.md"), WorkspacePathKindOutside, ""},
		{"memory directory itself", projectMemory, WorkspacePathKindOutside, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := svc.ResolveWorkspacePath(context.Background(), "ao-1", tc.path)
			if err != nil {
				t.Fatal(err)
			}
			if got.Kind != tc.wantKind || got.Path != tc.wantPath {
				t.Fatalf("ResolveWorkspacePath(%q) = {%s %q}, want {%s %q}", tc.path, got.Kind, got.Path, tc.wantKind, tc.wantPath)
			}
		})
	}
}

func TestGetAndUpdateMemoryFile(t *testing.T) {
	svc, projectMemory, worktreeMemory, _ := memoryFixture(t)
	if err := os.WriteFile(filepath.Join(projectMemory, "MEMORY.md"), []byte("project memory\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktreeMemory, "MEMORY.md"), []byte("worktree memory\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	projRes, err := svc.ResolveWorkspacePath(context.Background(), "ao-1", filepath.Join(projectMemory, "MEMORY.md"))
	if err != nil {
		t.Fatalf("ResolveWorkspacePath project MEMORY.md: %v", err)
	}
	wtRes, err := svc.ResolveWorkspacePath(context.Background(), "ao-1", filepath.Join(worktreeMemory, "MEMORY.md"))
	if err != nil {
		t.Fatalf("ResolveWorkspacePath worktree MEMORY.md: %v", err)
	}
	if projRes.RootID == "" || wtRes.RootID == "" || projRes.RootID == wtRes.RootID {
		t.Fatalf("expected distinct non-empty root IDs, got project=%q worktree=%q", projRes.RootID, wtRes.RootID)
	}
	wtSameName, err := svc.GetMemoryFile(context.Background(), "ao-1", "MEMORY.md", wtRes.RootID)
	if err != nil {
		t.Fatalf("GetMemoryFile worktree MEMORY.md: %v", err)
	}
	if wtSameName.Content != "worktree memory\n" {
		t.Fatalf("worktree MEMORY.md content = %q, want %q", wtSameName.Content, "worktree memory\n")
	}

	detail, err := svc.GetMemoryFile(context.Background(), "ao-1", "no-artifacts-use-repo.md", projRes.RootID)
	if err != nil {
		t.Fatalf("GetMemoryFile project memory: %v", err)
	}
	if detail.Content != "# Rule\nUse repo.\n" || detail.Status != WorkspaceFileUnmodified || !detail.Editable || detail.FileFingerprint == "" {
		t.Fatalf("unexpected detail: %+v", detail)
	}

	wtDetail, err := svc.GetMemoryFile(context.Background(), "ao-1", "worktree-note.md", "")
	if err != nil {
		t.Fatalf("GetMemoryFile worktree memory: %v", err)
	}
	if wtDetail.Content != "wt note\n" {
		t.Fatalf("worktree memory content = %q, want %q", wtDetail.Content, "wt note\n")
	}

	// Update with stale fingerprint fails with conflict.
	_, err = svc.UpdateMemoryFile(context.Background(), "ao-1", UpdateWorkspaceFileInput{
		Path:                    "no-artifacts-use-repo.md",
		Content:                 "# Updated\n",
		ExpectedFileFingerprint: "wrong-fingerprint",
	}, projRes.RootID)
	assertAPIErrorCode(t, err, "WORKSPACE_FILE_STALE")

	// Update with matching fingerprint succeeds and writes to disk.
	updated, err := svc.UpdateMemoryFile(context.Background(), "ao-1", UpdateWorkspaceFileInput{
		Path:                    "no-artifacts-use-repo.md",
		Content:                 "# Updated\nUse repo only.\n",
		ExpectedFileFingerprint: detail.FileFingerprint,
	}, projRes.RootID)
	if err != nil {
		t.Fatalf("UpdateMemoryFile: %v", err)
	}
	if updated.Content != "# Updated\nUse repo only.\n" || updated.FileFingerprint == detail.FileFingerprint {
		t.Fatalf("unexpected updated detail: %+v", updated)
	}
	onDisk, err := os.ReadFile(filepath.Join(projectMemory, "no-artifacts-use-repo.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(onDisk) != "# Updated\nUse repo only.\n" {
		t.Fatalf("disk content = %q", string(onDisk))
	}

	// Traversal, unknown rootId, and missing files are rejected.
	_, err = svc.GetMemoryFile(context.Background(), "ao-1", "../transcript.jsonl", "")
	assertAPIErrorCode(t, err, "INVALID_WORKSPACE_PATH")
	_, err = svc.GetMemoryFile(context.Background(), "ao-1", "missing.md", "")
	assertAPIErrorCode(t, err, "MEMORY_FILE_NOT_FOUND")
	_, err = svc.GetMemoryFile(context.Background(), "ao-1", "MEMORY.md", "unknown-root-id")
	assertAPIErrorCode(t, err, "MEMORY_FILE_NOT_FOUND")
}

func TestResolveWorkspacePathRejectsSymlinkedMemoryRoot(t *testing.T) {
	base := t.TempDir()
	projectRepo := filepath.Join(base, "repo")
	workspace := filepath.Join(base, "worktrees", "s")
	claudeConfig := filepath.Join(base, "claude-config")
	projectDir := filepath.Join(claudeConfig, "projects", claudeProjectKey(projectRepo))
	otherMemory := filepath.Join(claudeConfig, "projects", claudeProjectKey(filepath.Join(base, "other-repo")), "memory")

	for _, dir := range []string{projectRepo, workspace, projectDir, otherMemory} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(otherMemory, "secret.md"), []byte("secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkedMemory := filepath.Join(projectDir, "memory")
	if err := os.Symlink(otherMemory, symlinkedMemory); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	t.Setenv("CLAUDE_CONFIG_DIR", claudeConfig)
	st := newFakeStore()
	st.projects["proj-1"] = domain.ProjectRecord{ID: "proj-1", Path: projectRepo}
	st.sessions["ao-1"] = domain.SessionRecord{ID: "ao-1", ProjectID: "proj-1", Metadata: domain.SessionMetadata{WorkspacePath: workspace}}
	svc := &Service{store: st}

	got, err := svc.ResolveWorkspacePath(context.Background(), "ao-1", filepath.Join(otherMemory, "secret.md"))
	if err != nil {
		t.Fatal(err)
	}
	if got.Kind != WorkspacePathKindOutside {
		t.Fatalf("symlinked memory root target resolved as %s, want outside", got.Kind)
	}
	_, err = svc.GetMemoryFile(context.Background(), "ao-1", "secret.md", "")
	assertAPIErrorCode(t, err, "MEMORY_FILE_NOT_FOUND")
}

func TestResolveWorkspacePathAcceptsSessionClaudeHistoryDir(t *testing.T) {
	base := t.TempDir()
	projectRepo := filepath.Join(base, "repo")
	workspace := filepath.Join(base, "worktrees", "s")
	deviceConfig := filepath.Join(base, "claude-device")
	isolatedConfig := filepath.Join(base, "claude-history")
	isoMemory := filepath.Join(isolatedConfig, "projects", claudeProjectKey(projectRepo), "memory")
	for _, dir := range []string{projectRepo, workspace, deviceConfig, isoMemory} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	note := filepath.Join(isoMemory, "isolated-note.md")
	if err := os.WriteFile(note, []byte("from isolated history\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLAUDE_CONFIG_DIR", deviceConfig)
	st := newFakeStore()
	st.projects["proj-1"] = domain.ProjectRecord{ID: "proj-1", Path: projectRepo}
	st.sessions["ao-1"] = domain.SessionRecord{
		ID:        "ao-1",
		ProjectID: "proj-1",
		Metadata:  domain.SessionMetadata{WorkspacePath: workspace, ClaudeHistoryDir: isolatedConfig},
	}
	svc := &Service{store: st}
	got, err := svc.ResolveWorkspacePath(context.Background(), "ao-1", note)
	if err != nil {
		t.Fatal(err)
	}
	if got.Kind != WorkspacePathKindMemory || got.Path != "isolated-note.md" {
		t.Fatalf("ResolveWorkspacePath(isolated note) = {%s %q}, want {memory isolated-note.md}", got.Kind, got.Path)
	}
}
