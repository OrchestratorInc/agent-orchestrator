package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// gatewayReachesWorktrees reports whether a project's gateway settings files
// reach the worktrees its session tasks launch in. A checkout without Git
// launches agents in the workspace itself, so its settings always apply. A
// Git project's worktrees receive untracked workspace files only through the
// project's .worktreeinclude (see session_manager.copyWorktreeInclude), so
// each existing settings file must pass the copier's own two gates: listed
// through the include file's ignore patterns and ignored by the checkout's
// ordinary rules. The gates are asked of Git directly, not re-derived here,
// so directory patterns like ".claude/" behave exactly as the copier sees
// them.
func gatewayReachesWorktrees(projectPath string) bool {
	if _, err := os.Stat(filepath.Join(projectPath, ".git")); err != nil {
		return true
	}
	rels := []string{".claude/settings.json", ".claude/settings.local.json"}
	var existing []string
	for _, rel := range rels {
		if _, err := os.Stat(filepath.Join(projectPath, filepath.FromSlash(rel))); err == nil {
			existing = append(existing, rel)
		}
	}
	if len(existing) == 0 {
		return true
	}
	for _, rel := range existing {
		if !worktreeIncludeCopies(projectPath, rel) {
			return false
		}
	}
	return true
}

// worktreeIncludeCopies runs the copier's own ls-files query restricted to
// one path: the file must come back listed by the .worktreeinclude patterns
// (as an ignored other), and then pass check-ignore like the copier's second
// gate requires.
func worktreeIncludeCopies(projectPath, rel string) bool {
	out, err := worktreeReachGit(projectPath, "ls-files", "-z", "--others", "--ignored", "--exclude-from=.worktreeinclude", "--", rel)
	if err != nil {
		return false
	}
	for _, name := range strings.Split(string(out), "\x00") {
		if name == rel {
			return gitIgnores(projectPath, rel)
		}
	}
	return false
}

func worktreeReachGit(projectPath string, args ...string) ([]byte, error) {
	cmd := aoprocess.CommandContext(context.Background(), "git", append([]string{"-C", projectPath}, args...)...)
	return cmd.Output()
}

// gitIgnores mirrors the copier's check-ignore gate: exit 0 ignores the path,
// exit 1 does not, and any other failure counts as not ignored.
func gitIgnores(projectPath, rel string) bool {
	cmd := aoprocess.CommandContext(context.Background(), "git", "-C", projectPath, "check-ignore", "-q", "--", rel)
	return cmd.Run() == nil
}
