package hookutil

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/skillassets"
)

func TestEnsureWorkspaceGitignoreWritesSelfIgnoringFile(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".codex")
	if err := EnsureWorkspaceGitignore(dir, "hooks.json", "config.toml"); err != nil {
		t.Fatalf("ensure: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(dir, ".gitignore"))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	content := string(data)
	if !strings.Contains(content, GitignoreSentinel) {
		t.Fatalf("content missing sentinel: %q", content)
	}
	// Entries are anchored so only AO's files in THIS directory are ignored —
	// an agent's own files (even in the same dir) must keep counting as dirt.
	for _, want := range []string{"/.gitignore\n", "/hooks.json\n", "/config.toml\n"} {
		if !strings.Contains(content, want) {
			t.Errorf("content missing entry %q: %q", want, content)
		}
	}
}

func TestEnsureWorkspaceGitignoreIsIdempotent(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".codex")
	if err := EnsureWorkspaceGitignore(dir, "hooks.json"); err != nil {
		t.Fatalf("first ensure: %v", err)
	}
	first, err := os.ReadFile(filepath.Join(dir, ".gitignore"))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if err := EnsureWorkspaceGitignore(dir, "hooks.json"); err != nil {
		t.Fatalf("second ensure: %v", err)
	}
	second, err := os.ReadFile(filepath.Join(dir, ".gitignore"))
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(first) != string(second) {
		t.Fatalf("rewrite changed content:\nfirst:  %q\nsecond: %q", first, second)
	}
}

func TestFileExistsIgnoresExecBit(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "fake-binary")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	// FileExists must return true for a non-executable regular file — Cline
	// uses it as a do-not-clobber guard for existing user hook files.
	if !FileExists(path) {
		t.Fatalf("FileExists returned false for non-executable regular file")
	}
	if err := os.Chmod(path, 0o755); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	if !FileExists(path) {
		t.Fatalf("FileExists returned false for executable regular file")
	}
}

func TestIsExecutableFileChecksExecBit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("exec-bit check is skipped on Windows")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "fake-binary")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	// IsExecutableFile must return false for a non-executable regular file.
	if IsExecutableFile(path) {
		t.Fatalf("IsExecutableFile returned true for non-executable file")
	}
	if err := os.Chmod(path, 0o755); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	if !IsExecutableFile(path) {
		t.Fatalf("IsExecutableFile returned false for executable file")
	}
}

func TestEnsureWorkspaceGitignoreLeavesForeignFileUntouched(t *testing.T) {
	dir := filepath.Join(t.TempDir(), ".codex")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	foreign := "# user rules\n*.log\n"
	path := filepath.Join(dir, ".gitignore")
	if err := os.WriteFile(path, []byte(foreign), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := EnsureWorkspaceGitignore(dir, "hooks.json"); err != nil {
		t.Fatalf("ensure: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(data) != foreign {
		t.Fatalf("foreign .gitignore was modified: %q", data)
	}
}

func TestForeignGitignoreFallsBackToTheRepositoryExclude(t *testing.T) {
	repo := t.TempDir()
	git := func(dir string, args ...string) string {
		t.Helper()
		out, err := exec.Command("git", append([]string{"-C", dir, "-c", "user.email=a@b", "-c", "user.name=a"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return string(out)
	}
	git(repo, "init", "-q")
	skills := filepath.Join(repo, ".opencode", "skills")
	if err := os.MkdirAll(skills, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skills, ".gitignore"), []byte("*.tmp\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	git(repo, "add", ".")
	git(repo, "commit", "-qm", "project skills")
	worktree := filepath.Join(t.TempDir(), "wt")
	git(repo, "worktree", "add", "-q", worktree)
	dir := filepath.Join(worktree, ".opencode", "skills")
	if err := os.WriteFile(filepath.Join(dir, ".using-ao.ao-managed"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := EnsureWorkspaceGitignore(dir, ".using-ao.ao-managed", "using-ao/"); err != nil {
			t.Fatal(err)
		}
	}
	if status := git(worktree, "status", "--porcelain"); status != "" {
		t.Fatalf("AO's files show in git status: %q", status)
	}
	exclude, _ := os.ReadFile(filepath.Join(repo, ".git", "info", "exclude"))
	if strings.Count(string(exclude), "/.opencode/skills/.using-ao.ao-managed") != 1 {
		t.Fatalf("exclude = %q", exclude)
	}

	opencode := filepath.Join(worktree, ".opencode")
	if err := os.WriteFile(filepath.Join(opencode, ".gitignore"), []byte("*.tmp\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(opencode, "package.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := EnsureWorkspaceGitignore(opencode, "package.json", "node_modules"); err != nil {
		t.Fatal(err)
	}
	exclude, _ = os.ReadFile(filepath.Join(repo, ".git", "info", "exclude"))
	if strings.Contains(string(exclude), "package.json") || strings.Contains(string(exclude), "node_modules") {
		t.Fatalf("a name a user may write went to the exclude every worktree shares: %q", exclude)
	}
	if status := git(worktree, "status", "--porcelain", "--untracked-files=all"); !strings.Contains(status, ".opencode/package.json") {
		t.Fatalf("a user's package.json would be removed with the worktree: %q", status)
	}
}

func TestBugTriageSkillInstallsCleanlyAndUninstalls(t *testing.T) {
	workspace := t.TempDir()
	if out, err := exec.Command("git", "-C", workspace, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	skillsDir := filepath.Join(workspace, ".harness", "skills")
	// The using-ao install owns this .gitignore and rewrites it with only its marker.
	if err := EnsureWorkspaceGitignore(skillsDir, ".using-ao.ao-managed"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := InstallBugTriageSkill(skillsDir); err != nil {
			t.Fatal(err)
		}
	}
	skill, err := os.ReadFile(filepath.Join(skillsDir, "bug-triage", "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(skill, skillassets.BugTriageSkill()) {
		t.Fatal("installed skill differs from the embedded one")
	}
	// Untracked files here would make git worktree remove refuse at teardown.
	status, err := exec.Command("git", "-C", workspace, "status", "--porcelain", "--untracked-files=all").CombinedOutput()
	if err != nil {
		t.Fatalf("git status: %v: %s", err, status)
	}
	if len(status) != 0 {
		t.Fatalf("install left untracked files:\n%s", status)
	}
	if err := UninstallBugTriageSkill(skillsDir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(skillsDir, "bug-triage")); !os.IsNotExist(err) {
		t.Fatalf("skill survived uninstall: %v", err)
	}
}

func TestBugTriageSkillRepairsAnInterruptedInstall(t *testing.T) {
	for name, marker := range map[string]bool{"marker without skill": true, "empty folder": false, "temp file only": false} {
		t.Run(name, func(t *testing.T) {
			workspace := t.TempDir()
			if out, err := exec.Command("git", "-C", workspace, "init", "-q").CombinedOutput(); err != nil {
				t.Fatalf("git init: %v: %s", err, out)
			}
			// Pattern characters in the project path must not change which files match.
			skillsDir := filepath.Join(workspace, "notes[draft", "skills")
			skillDir := filepath.Join(skillsDir, "bug-triage")
			if err := os.MkdirAll(skillDir, 0o750); err != nil {
				t.Fatal(err)
			}
			if marker {
				if err := os.WriteFile(filepath.Join(skillDir, bugTriageMarkerFile), []byte(bugTriageSentinel+"\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if name == "temp file only" {
				if err := os.WriteFile(filepath.Join(skillDir, ".ao-tmp-123"), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := InstallBugTriageSkill(skillsDir); err != nil {
				t.Fatal(err)
			}
			skill, err := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
			if err != nil || !bytes.Equal(skill, skillassets.BugTriageSkill()) {
				t.Fatalf("interrupted install not repaired: err=%v", err)
			}
			if managed, err := bugTriageManaged(skillDir); err != nil || !managed {
				t.Fatalf("repaired skill is not marked as AO's: managed=%v err=%v", managed, err)
			}
			// An interrupted write's temp file must not stay behind as dirt.
			status, err := exec.Command("git", "-C", workspace, "status", "--porcelain", "--untracked-files=all").CombinedOutput()
			if err != nil || len(status) != 0 {
				t.Fatalf("repair left untracked files: %v\n%s", err, status)
			}
		})
	}
}

func TestBugTriageSkillLeavesAProjectsOwnSkill(t *testing.T) {
	skillsDir := t.TempDir()
	own := filepath.Join(skillsDir, "bug-triage", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(own), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(own, []byte("project skill"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := InstallBugTriageSkill(skillsDir); err != nil {
		t.Fatalf("a project's own skill must not stop the session: %v", err)
	}
	if err := UninstallBugTriageSkill(skillsDir); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(own); err != nil || string(data) != "project skill" {
		t.Fatalf("project skill changed: data=%q err=%v", data, err)
	}
}

func TestErrorOriginStack(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, ".gitignore"), 0o700); err != nil {
		t.Fatal(err)
	}
	err := EnsureWorkspaceGitignore(dir)
	errorstest.RequireOriginStack(t, err, "adapters/agent/hookutil")
}

func TestGitRepositoryResolvesRelativeCommonDirThroughSymlinkedMetadata(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	common := filepath.Join(base, "main", ".git")
	metadata := filepath.Join(common, "worktrees", "wt")
	if err := os.MkdirAll(metadata, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(metadata, "commondir"), []byte("../..\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(base, "wt")
	if err := os.MkdirAll(workspace, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(metadata, filepath.Join(workspace, ".git")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	root, got, ok := gitRepository(filepath.Join(workspace, ".kiro", "agents"))
	if !ok {
		t.Fatal("symlinked repository metadata was not found")
	}
	if root != workspace || got != common {
		t.Fatalf("gitRepository() = (%q, %q), want (%q, %q)", root, got, workspace, common)
	}
}

func TestAOOwnedPathRecognizesKiroProfileAtAnyWorkspaceDepth(t *testing.T) {
	for _, rel := range []string{
		".kiro/agents/ao.json",
		"sub/.kiro/agents/ao.json",
		filepath.Join("nested", "workspace", ".kiro", "agents", "ao.json"),
	} {
		if !aoOwnedPath(rel) {
			t.Errorf("aoOwnedPath(%q) = false, want true", rel)
		}
	}
	for _, rel := range []string{
		".kiro/agents/other.json",
		"sub/.kiro/agents/other.json",
		"sub/ao.json",
		"sub/xkiro/agents/ao.json",
		"sub/.kiro/agents/ao.json/extra",
	} {
		if aoOwnedPath(rel) {
			t.Errorf("aoOwnedPath(%q) = true, want false", rel)
		}
	}
}
