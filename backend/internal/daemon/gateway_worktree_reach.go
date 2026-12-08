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
// project's .worktreeinclude (see session_manager.copyWorktreeInclude, which
// copies a file only when it is listed there and gitignored), so each
// existing settings file must pass the same two gates to reach a task.
func gatewayReachesWorktrees(projectPath string) bool {
	if _, err := os.Stat(filepath.Join(projectPath, ".git")); err != nil {
		return true
	}
	rels := []string{filepath.Join(".claude", "settings.json"), filepath.Join(".claude", "settings.local.json")}
	var existing []string
	for _, rel := range rels {
		if _, err := os.Stat(filepath.Join(projectPath, rel)); err == nil {
			existing = append(existing, rel)
		}
	}
	if len(existing) == 0 {
		return true
	}
	includeRaw, err := os.ReadFile(filepath.Join(projectPath, ".worktreeinclude"))
	if err != nil {
		return false
	}
	for _, rel := range existing {
		if !worktreeIncludeLists(includeRaw, rel) || !gitIgnores(projectPath, rel) {
			return false
		}
	}
	return true
}

// worktreeIncludeLists reports whether the include file names rel, by exact
// path or a glob. Proper gitignore-style negation is not matched: a negated
// pattern cannot make the copier take the file anyway.
func worktreeIncludeLists(raw []byte, rel string) bool {
	slash := filepath.ToSlash(rel)
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if line == slash {
			return true
		}
		if ok, err := filepath.Match(line, slash); err == nil && ok {
			return true
		}
	}
	return false
}

// gitIgnores mirrors the copier's check-ignore gate: exit 0 ignores the path,
// exit 1 does not, and any other failure counts as not ignored.
func gitIgnores(projectPath, rel string) bool {
	cmd := aoprocess.CommandContext(context.Background(), "git", "-C", projectPath, "check-ignore", "-q", "--", rel)
	return cmd.Run() == nil
}
