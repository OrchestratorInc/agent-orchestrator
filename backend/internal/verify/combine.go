package verify

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// Git runs git in dir and returns its output.
func Git(ctx context.Context, dir string, args ...string) (string, error) {
	// The person's hooks are for their own checkouts, not for a throwaway one.
	cmd := aoprocess.CommandContext(ctx, "git", append([]string{"-c", "core.hooksPath=" + os.DevNull}, args...)...)
	cmd.Dir = dir
	// The merge commits of a combined checkout are thrown away with it, so
	// they need no person's name.
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=ao verify", "GIT_AUTHOR_EMAIL=verify@localhost",
		"GIT_COMMITTER_NAME=ao verify", "GIT_COMMITTER_EMAIL=verify@localhost", "GIT_TERMINAL_PROMPT=0")
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		if text == "" {
			text = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", args[0], text)
	}
	return text, nil
}

// Combine makes a throwaway checkout of root's current commit with branches
// merged into it, so changes made apart are tested together before any of them
// is merged. Nothing in root changes: no branch, no file. remove deletes the
// checkout.
func Combine(ctx context.Context, root string, branches []string) (dir string, remove func(), err error) {
	parent, err := os.MkdirTemp("", "ao-verify-")
	if err != nil {
		return "", nil, err
	}
	dir = filepath.Join(parent, "checkout")
	// Named apart from the result, which an early return sets to nil.
	discard := func() {
		cleanup := context.WithoutCancel(ctx)
		_, _ = Git(cleanup, root, "worktree", "remove", "--force", dir)
		_ = os.RemoveAll(parent)
		_, _ = Git(cleanup, root, "worktree", "prune")
	}
	defer func() {
		if err != nil {
			discard()
		}
	}()
	if _, err = Git(ctx, root, "worktree", "add", "--detach", dir, "HEAD"); err != nil {
		return "", nil, err
	}
	for _, branch := range branches {
		var commit string
		if commit, err = resolve(ctx, root, branch); err != nil {
			return "", nil, err
		}
		if _, mergeErr := Git(ctx, dir, "merge", "--no-ff", "--no-edit", "--no-verify", "--no-gpg-sign", "-m", "Merge "+branch, commit); mergeErr != nil {
			files, _ := Git(ctx, dir, "diff", "--name-only", "--diff-filter=U")
			if files == "" {
				err = fmt.Errorf("%s does not merge: %w", branch, mergeErr)
			} else {
				err = fmt.Errorf("%s does not merge with the branches before it: both change %s",
					branch, strings.ReplaceAll(files, "\n", ", "))
			}
			return "", nil, err
		}
	}
	return dir, discard, nil
}

// resolve is branch's newest commit: the remote's when it has the branch,
// since other sessions push there, else this clone's.
func resolve(ctx context.Context, root, branch string) (string, error) {
	if strings.HasPrefix(branch, "-") {
		return "", fmt.Errorf("%q is not a branch", branch)
	}
	if _, err := Git(ctx, root, "fetch", "--quiet", "origin", branch); err == nil {
		return Git(ctx, root, "rev-parse", "--verify", "FETCH_HEAD^{commit}")
	}
	commit, err := Git(ctx, root, "rev-parse", "--verify", "--quiet", branch+"^{commit}")
	if err != nil {
		return "", errors.New("no branch " + branch + " here or on origin")
	}
	return commit, nil
}
