package hookutil

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// CursorStandingRulePath is the repo-relative path, in Git's slash spelling.
const CursorStandingRulePath = ".cursor/rules/ao-agent-orchestrator.mdc"

const cursorRuleFingerprintName = "ao-cursor-standing-rule.sha256"

// RecordCursorStandingRule records the exact bytes AO installed, in this linked
// worktree's own Git metadata (never the shared info/exclude). Existing standalone
// repositories and non-Git workspaces do not need a teardown fingerprint.
func RecordCursorStandingRule(ctx context.Context, workspace string, body []byte) error {
	path, err := cursorRuleFingerprintPath(ctx, "git", workspace)
	if err != nil || path == "" {
		return err
	}
	sum := sha256.Sum256(body)
	return AtomicWriteFile(path, sum[:], 0o600)
}

// HasUnchangedCursorStandingRule is only proof about the bytes on disk. The
// caller must separately establish this is the sole untracked path in Git.
func HasUnchangedCursorStandingRule(ctx context.Context, git, workspace string) bool {
	root, err := os.OpenRoot(workspace)
	if err != nil {
		return false
	}
	defer func() { _ = root.Close() }()
	for _, parent := range []string{".cursor", ".cursor/rules"} {
		if st, err := root.Lstat(parent); err != nil || !st.IsDir() {
			return false
		}
	}
	st, err := root.Lstat(CursorStandingRulePath)
	if err != nil || !st.Mode().IsRegular() || st.Size() > 4<<20 {
		return false
	}
	path, err := cursorRuleFingerprintPath(ctx, git, workspace)
	if err != nil || path == "" {
		return false
	}
	if st, err := os.Lstat(path); err != nil || !st.Mode().IsRegular() || st.Size() != sha256.Size {
		return false
	}
	expected, err := os.ReadFile(path) //nolint:gosec // private linked-worktree Git metadata
	if err != nil {
		return false
	}
	body, err := root.ReadFile(CursorStandingRulePath)
	if err != nil {
		return false
	}
	sum := sha256.Sum256(body)
	return bytes.Equal(expected, sum[:])
}

func cursorRuleFingerprintPath(ctx context.Context, git, workspace string) (string, error) {
	// A linked worktree has a regular .git pointer; avoid touching ordinary
	// repos and scratch sessions. Git resolves the pointer, even after AO
	// moved the directory aside, before its registration is pruned.
	if !cursorRegularMetadataFile(filepath.Join(workspace, ".git")) {
		return "", nil
	}
	cmd := process.CommandContext(ctx, git, "-C", workspace, "rev-parse", "--absolute-git-dir")
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("read linked worktree Git directory: %w", err)
	}
	dir := strings.TrimSpace(string(out))
	if !filepath.IsAbs(dir) {
		return "", nil
	}
	// Submodules also have a .git pointer; only a linked worktree has a
	// standalone administrative directory with a commondir reference.
	if !cursorRegularMetadataFile(filepath.Join(dir, "commondir")) {
		return "", nil
	}
	return filepath.Join(dir, cursorRuleFingerprintName), nil
}

func cursorRegularMetadataFile(path string) bool {
	st, err := os.Lstat(path)
	return err == nil && st.Mode().IsRegular()
}
