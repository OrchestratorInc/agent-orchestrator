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

// Combine makes a throwaway checkout of root's current commit with changes
// merged into it, so changes made apart are tested together before any of them
// is merged. Nothing in root changes: no branch, no file. remove deletes the
// checkout.
func Combine(ctx context.Context, root string, changes []With) (dir string, remove func(), err error) {
	return checkOut(ctx, root, "", changes)
}

// checkOut is Combine from the newest commit of base on origin, or from root's
// current commit when base is empty.
func checkOut(ctx context.Context, root, base string, changes []With) (dir string, remove func(), err error) {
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
	if _, err = Git(ctx, root, "worktree", "add", "--no-checkout", "--detach", dir, "HEAD"); err != nil {
		return "", nil, err
	}
	commit := "HEAD"
	if base != "" {
		if commit, err = fetch(ctx, dir, base); err != nil {
			return "", nil, err
		}
	}
	if _, err = Git(ctx, dir, "reset", "--quiet", "--hard", commit); err != nil {
		return "", nil, err
	}
	for _, change := range changes {
		if commit, err = resolve(ctx, dir, change); err != nil {
			return "", nil, err
		}
		if _, mergeErr := Git(ctx, dir, "merge", "--no-ff", "--no-edit", "--no-verify", "--no-gpg-sign", "-m", "Merge "+change.Name, commit); mergeErr != nil {
			files, _ := Git(ctx, dir, "diff", "--name-only", "--diff-filter=U")
			if files == "" {
				err = fmt.Errorf("%s does not merge: %w", change.Name, mergeErr)
			} else {
				err = fmt.Errorf("%s does not merge with the changes before it: both change %s",
					change.Name, strings.ReplaceAll(files, "\n", ", "))
			}
			return "", nil, err
		}
	}
	return dir, discard, nil
}

// fetch is the newest commit of ref on origin. FETCH_HEAD is dir's own, so runs
// that share a clone do not see each other's.
func fetch(ctx context.Context, dir, ref string) (string, error) {
	if _, err := Git(ctx, dir, "fetch", "--quiet", "--no-tags", "origin", ref); err != nil {
		return "", err
	}
	return Git(ctx, dir, "rev-parse", "--verify", "FETCH_HEAD^{commit}")
}

// resolve is the change's newest commit: the remote's when it has it, since
// other sessions push there, else this clone's.
func resolve(ctx context.Context, dir string, change With) (string, error) {
	commit, fetchErr := fetch(ctx, dir, change.Ref)
	if fetchErr == nil {
		return commit, nil
	}
	if strings.HasPrefix(change.Ref, "refs/pull/") {
		return "", fmt.Errorf("pull request %s: %w", change.Name, fetchErr)
	}
	commit, err := Git(ctx, dir, "rev-parse", "--verify", "--quiet", change.Ref+"^{commit}")
	if err != nil {
		return "", errors.New("no branch " + change.Name + " here or on origin")
	}
	return commit, nil
}
