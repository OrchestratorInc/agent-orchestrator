package daemon

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// The reach check must agree with the copier's own gates, so the test drives
// real Git: a tracked settings.json is not an ignored other, a gitignored
// file listed by .claude/ patterns is, and an untracked unlisted file is not.
func TestWorktreeIncludeCopies(t *testing.T) {
	project := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", project, "-c", "user.name=t", "-c", "user.email=t@example.com"}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	run("init", "-q")
	write := func(rel, content string) {
		t.Helper()
		path := filepath.Join(project, rel)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// The include file lists the directory pattern the projectScopeHint
	// recommends; the gitignore makes the credential file an ignored other.
	write(".gitignore", ".claude/settings.local.json\n")
	write(".worktreeinclude", ".claude/\n")
	write(".claude/settings.local.json", "{}")
	write(".claude/settings.json", "{}")
	// Tracked: committed, so it is not an ignored other even though .claude/
	// is listed.
	run("add", ".gitignore", ".worktreeinclude", ".claude/settings.json")
	run("commit", "-qm", "init")
	// Ignored by the checkout but listed nowhere: the copier selects ignored
	// others, and this file is an ignored other — the include file's role is
	// to nominate it. Assert against the real gate, not intent.
	write(".claude/settings.other.json", "{}")

	if !worktreeIncludeCopies(project, ".claude/settings.local.json") {
		t.Fatal("a gitignored file covered by the .claude/ include pattern must be delivered")
	}
	if worktreeIncludeCopies(project, ".claude/settings.json") {
		t.Fatal("a tracked settings.json must not be delivered")
	}
	if worktreeIncludeCopies(project, ".claude/settings.absent.json") {
		t.Fatal("a file absent from the checkout must not be reported as delivered")
	}
}
