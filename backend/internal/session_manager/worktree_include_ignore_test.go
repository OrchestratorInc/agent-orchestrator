package sessionmanager

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/workspace/gitworktree"
	workspacerouter "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/workspace/router"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func newIncludedWorktree(t *testing.T, project string) (string, *gitworktree.Workspace) {
	t.Helper()
	root := t.TempDir()
	workspace := filepath.Join(root, "workspace")
	runManagerGit(t, project, "worktree", "add", "--detach", workspace, "HEAD")
	adapter, err := gitworktree.New(gitworktree.Options{
		ManagedRoot: root, RepoResolver: gitworktree.StaticRepoResolver{"project": project},
	})
	if err != nil {
		t.Fatal(err)
	}
	return workspace, adapter
}

func TestWorktreeIncludeRejectsSourceOnlyIgnore(t *testing.T) {
	project := newManagerGitRepo(t)
	writeTestFile(t, filepath.Join(project, ".gitignore"), ".env\n")
	writeTestFile(t, filepath.Join(project, ".worktreeinclude"), ".env\n")
	writeTestFile(t, filepath.Join(project, ".env"), "private configuration")
	workspace, adapter := newIncludedWorktree(t, project)
	if err := (&Manager{workspace: adapter}).provisionWorkspace(context.Background(), domain.ProjectRecord{Path: project}, "", workspace); err != nil {
		t.Fatalf("skip a source-only ignored file: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(workspace, ".env")); !os.IsNotExist(err) {
		t.Fatalf("private file became visible to Git: %v", err)
	}
}

func TestWorktreeIncludeTemporaryCopiesStayIgnored(t *testing.T) {
	project := newManagerGitRepo(t)
	writeTestFile(t, filepath.Join(project, ".gitignore"), ".env\n")
	runManagerGit(t, project, "add", ".gitignore")
	runManagerGit(t, project, "commit", "-m", "ignore private configuration")
	writeTestFile(t, filepath.Join(project, ".worktreeinclude"), ".env\n")
	writeTestFile(t, filepath.Join(project, ".env"), "private configuration")
	workspace, adapter := newIncludedWorktree(t, project)
	if err := (&Manager{workspace: adapter}).provisionWorkspace(context.Background(), domain.ProjectRecord{Path: project}, "", workspace); err != nil {
		t.Fatal(err)
	}
	// A stopped process cannot run deferred cleanup. Model the file it leaves.
	writeTestFile(t, filepath.Join(workspace, ".ao-include-orphan"), "partial private configuration")
	visible := runManagerGit(t, workspace, "ls-files", "--others", "--exclude-standard")
	if strings.Contains(visible, ".ao-include-orphan") {
		t.Fatal("an abandoned temporary copy is eligible for Git staging")
	}
}

func TestWorktreeIncludeRejectsUnignoredTemporaryCopy(t *testing.T) {
	project := newManagerGitRepo(t)
	writeTestFile(t, filepath.Join(project, ".gitignore"), ".env\n")
	runManagerGit(t, project, "add", ".gitignore")
	runManagerGit(t, project, "commit", "-m", "ignore private configuration")
	writeTestFile(t, filepath.Join(project, ".worktreeinclude"), ".env\n")
	writeTestFile(t, filepath.Join(project, ".env"), "private configuration")
	workspace, adapter := newIncludedWorktree(t, project)
	writeTestFile(t, filepath.Join(workspace, ".gitignore"), ".env\n!.ao-include-*\n")
	if err := (&Manager{workspace: adapter}).provisionWorkspace(context.Background(), domain.ProjectRecord{Path: project}, "", workspace); err == nil {
		t.Error("copy succeeded when its temporary file would be visible to Git")
	}
	if _, err := os.Lstat(filepath.Join(workspace, ".env")); !os.IsNotExist(err) {
		t.Fatalf("copy started before temporary-file protection: %v", err)
	}
}

func TestWorktreeIncludeExclusionFailureStopsCopy(t *testing.T) {
	project := newManagerGitRepo(t)
	writeTestFile(t, filepath.Join(project, ".gitignore"), ".env\n")
	runManagerGit(t, project, "add", ".gitignore")
	runManagerGit(t, project, "commit", "-m", "ignore private configuration")
	writeTestFile(t, filepath.Join(project, ".worktreeinclude"), ".env\n")
	writeTestFile(t, filepath.Join(project, ".env"), "private configuration")
	workspace, _ := newIncludedWorktree(t, project)
	failure := errors.New("cannot protect temporary copies")
	m := &Manager{workspace: &fakeWorkspace{addExcludeErr: failure}}
	if err := m.provisionWorkspace(context.Background(), domain.ProjectRecord{Path: project}, "", workspace); !errors.Is(err, failure) {
		t.Fatalf("copy error = %v, want exclusion error", err)
	}
	if _, err := os.Lstat(filepath.Join(workspace, ".env")); !os.IsNotExist(err) {
		t.Fatalf("copy started before temporary-file protection: %v", err)
	}
}

func TestWorktreeIncludeRoutesExclusionToProject(t *testing.T) {
	project := newManagerGitRepo(t)
	writeTestFile(t, filepath.Join(project, ".gitignore"), ".env\n")
	runManagerGit(t, project, "add", ".gitignore")
	runManagerGit(t, project, "commit", "-m", "ignore private configuration")
	writeTestFile(t, filepath.Join(project, ".worktreeinclude"), ".env\n")
	writeTestFile(t, filepath.Join(project, ".env"), "private configuration")
	workspace, adapter := newIncludedWorktree(t, project)
	m := &Manager{workspace: workspacerouter.New(workspacerouter.Deps{Git: adapter, Scratch: &fakeWorkspace{}})}
	if err := m.provisionWorkspace(context.Background(), domain.ProjectRecord{ID: "project", Path: project}, "", workspace); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(workspace, ".env")); err != nil || string(got) != "private configuration" {
		t.Fatalf("project file was not copied: %q, %v", got, err)
	}
}

func TestRemovedCloudSandboxWorktreeRunsNoProjectScripts(t *testing.T) {
	project := newManagerGitRepo(t)
	writeTestFile(t, filepath.Join(project, ".gitignore"), ".env*\n")
	writeTestFile(t, filepath.Join(project, ".worktreeinclude"), ".env\n")
	writeTestFile(t, filepath.Join(project, ".env"), "private")
	writeTestFile(t, filepath.Join(project, ".env.local"), "private")
	m, st, _, _ := newManager()
	m.dataDir = t.TempDir()
	workspace := filepath.Join(m.dataDir, "worktrees", ".orchestrator-sandbox", "mer", "mer-1")
	if err := os.MkdirAll(workspace, 0o700); err != nil {
		t.Fatal(err)
	}
	record := st.projects["mer"]
	record.Path = project
	record.Config.Symlinks = []string{".env.local"}
	record.Config.PostCreate = []string{"echo ran > setup-ran"}
	record.Config.PreRemove = []string{"echo ran > cleanup-ran"}
	st.projects["mer"] = record
	if err := m.provisionWorkspace(context.Background(), record, "", workspace); err != nil {
		t.Fatal(err)
	}
	if err := m.runPreRemoveContext(context.Background(), mkLive("mer-1"), workspace); err != nil {
		t.Fatal(err)
	}
	if entries, err := os.ReadDir(workspace); err != nil || len(entries) != 0 {
		t.Fatalf("files in the worktree = %v, err = %v", entries, err)
	}
}
