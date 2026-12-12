package gitworktree

import (
	"context"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// ReadDefaultBranchFile reads a committed regular file from the resolved default branch (remote-tracking when present, or local branch fallback), never a PR's head or worktree.
// A file larger than maxBytes is rejected from its object size, before its contents are loaded.
func (w *Workspace) ReadDefaultBranchFile(ctx context.Context, repo, branch, path string, maxBytes int) (string, error) {
	if maxBytes <= 0 {
		return "", errors.New("gitworktree: maxBytes must be positive")
	}
	branch = strings.TrimSpace(branch)
	path = strings.TrimSpace(path)
	rel := filepath.ToSlash(filepath.Clean(path))
	if !filepath.IsLocal(path) || strings.HasPrefix(path, "\\") || rel == "." || !fs.ValidPath(rel) {
		return "", errors.New("gitworktree: path must identify a file inside the repository")
	}
	if strings.TrimSpace(repo) == "" {
		return "", errors.New("gitworktree: registered repository path is required")
	}
	target, err := w.ResolveDefaultBranch(ctx, repo, branch)
	if err != nil {
		return "", err
	}
	ref := target.BaseRef
	if !strings.HasPrefix(ref, "refs/remotes/") && !strings.HasPrefix(ref, "refs/heads/") {
		return "", errors.New("gitworktree: default branch needs a remote-tracking or local branch ref")
	}

	// Replacement objects and non-regular entries could swap in content the default branch does not hold.
	git := func(args ...string) ([]byte, error) {
		return w.run(ctx, w.binary, append([]string{"-C", repo, "--no-replace-objects", "--literal-pathspecs"}, args...)...)
	}
	entry, err := git("ls-tree", "-z", "--long", "--full-tree", ref+"^{commit}", "--", rel)
	if err != nil {
		return "", errors.Errorf("gitworktree: find file in default branch: %w", err)
	}
	meta, name, _ := strings.Cut(strings.TrimSuffix(string(entry), "\x00"), "\t")
	fields := strings.Fields(meta)
	if name != rel || len(fields) != 4 || (fields[0] != "100644" && fields[0] != "100755") || fields[1] != "blob" {
		return "", errors.New("gitworktree: path must identify a regular file in the default branch")
	}
	size, err := strconv.Atoi(fields[3])
	if err != nil {
		return "", errors.Errorf("gitworktree: read file size in default branch: %w", err)
	}
	if size > maxBytes {
		return "", errors.Errorf("gitworktree: file in default branch is %d bytes, over the %d-byte limit", size, maxBytes)
	}
	body, err := git("cat-file", "blob", fields[2])
	if err != nil {
		return "", errors.Errorf("gitworktree: read default branch file: %w", err)
	}
	return string(body), nil
}
