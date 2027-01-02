package verify

import (
	"cmp"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// Git runs git in dir and returns its output.
func Git(ctx context.Context, dir string, args ...string) (string, error) {
	return gitOutput(args[0], gitCommand(ctx, dir, args...))
}

// gitCommand is a git command in dir that asks nothing.
func gitCommand(ctx context.Context, dir string, args ...string) *exec.Cmd {
	// The person's hooks are for their own checkouts, not for a throwaway one.
	cmd := aoprocess.CommandContext(ctx, "git", append([]string{"-c", "core.hooksPath=" + os.DevNull}, args...)...)
	cmd.Dir = dir
	// The merge commits of a combined checkout are thrown away with it, so
	// they need no person's name.
	cmd.Env = append(withoutRepository(os.Environ()), "GIT_AUTHOR_NAME=ao verify", "GIT_AUTHOR_EMAIL=verify@localhost",
		"GIT_COMMITTER_NAME=ao verify", "GIT_COMMITTER_EMAIL=verify@localhost", "GIT_TERMINAL_PROMPT=0")
	return cmd
}

// withoutRepository is env without the variables that make git work on another
// repository than the one of its folder, as they are set inside a git hook.
func withoutRepository(env []string) []string {
	return slices.DeleteFunc(slices.Clone(env), func(variable string) bool {
		name, _, _ := strings.Cut(variable, "=")
		return slices.Contains([]string{"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
			"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"}, name)
	})
}

// gitOutput runs cmd, whose name is for its error.
func gitOutput(name string, cmd *exec.Cmd) (string, error) {
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		if text == "" {
			text = err.Error()
		}
		return "", fmt.Errorf("git %s: %s", name, text)
	}
	return text, nil
}

// Combine makes a throwaway checkout of root's current commit with changes
// merged into it, so changes made apart are tested together before any of them
// is merged. Nothing in root changes: no branch, no file. It notes in changes
// what it merged. remove deletes the checkout.
func Combine(ctx context.Context, root string, changes []With) (dir string, remove func(), err error) {
	return checkOut(ctx, root, "", changes)
}

// checkOut is Combine from the newest commit of base on origin, or from root's
// current commit when base is empty.
func checkOut(ctx context.Context, root, base string, changes []With) (dir string, remove func(), err error) {
	dir, discard, err := throwaway(ctx, root)
	if err != nil {
		return "", nil, err
	}
	defer func() {
		if err != nil {
			discard()
		}
	}()
	commit := "HEAD"
	if base != "" {
		if commit, err = fetch(ctx, dir, base); err != nil {
			return "", nil, err
		}
	}
	if _, err = Git(ctx, dir, "reset", "--quiet", "--hard", commit); err != nil {
		return "", nil, err
	}
	for i := range changes {
		change := &changes[i]
		if commit, err = resolve(ctx, dir, change); err != nil {
			return "", nil, err
		}
		if err = mergeInto(ctx, dir, change.Name, commit); err != nil {
			var conflict *conflictError
			if errors.As(err, &conflict) {
				err = fmt.Errorf("%s does not merge with the changes before it: both change %s", change.Name, conflict.files)
			}
			return "", nil, err
		}
	}
	return dir, discard, nil
}

// throwaway makes an empty checkout of root's repository, in a folder with
// root's name. remove deletes it.
func throwaway(ctx context.Context, root string) (dir string, remove func(), err error) {
	parent, err := os.MkdirTemp("", "ao-verify-")
	if err != nil {
		return "", nil, err
	}
	dir = filepath.Join(parent, strings.TrimSuffix(filepath.Base(root), ".git"))
	remove = func() { endCopy(ctx, dir) }
	// Not root: that can be a copy too, and gone before this one.
	repository, err := Git(ctx, root, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err = errors.Join(err, noteCopy(dir, repository)); err == nil {
		_, err = Git(ctx, root, "worktree", "add", "--no-checkout", "--detach", dir, "HEAD")
	}
	if err != nil {
		removeCopy(ctx, dir)
		_ = os.RemoveAll(parent)
		return "", nil, err
	}
	return dir, remove, nil
}

// conflictError names the files that a merge leaves for a person.
type conflictError struct{ files string }

func (e *conflictError) Error() string { return "both change " + e.files }

// mergeInto merges commit, which the person knows as name, into the checkout at dir.
func mergeInto(ctx context.Context, dir, name, commit string) error {
	_, err := Git(ctx, dir, "merge", "--no-ff", "--no-edit", "--no-verify", "--no-gpg-sign", "-m", "Merge "+name, commit)
	if err == nil {
		return nil
	}
	if files, _ := Git(ctx, dir, "diff", "--name-only", "--diff-filter=U"); files != "" {
		return &conflictError{files: strings.ReplaceAll(files, "\n", ", ")}
	}
	return fmt.Errorf("%s does not merge: %w", name, err)
}

// fetch is the newest commit of ref on origin. FETCH_HEAD is dir's own, so runs
// that share a clone do not see each other's.
func fetch(ctx context.Context, dir, ref string) (string, error) {
	if _, err := Git(ctx, dir, "fetch", "--quiet", "--no-tags", "origin", ref); err != nil {
		return "", err
	}
	return Git(ctx, dir, "rev-parse", "--verify", "FETCH_HEAD^{commit}")
}

// resolve notes the change's newest commit in it: origin's, since other
// sessions push there. Only a branch that origin does not have, as it says
// itself, may be this computer's own.
func resolve(ctx context.Context, dir string, change *With) (string, error) {
	own := change.Commit
	change.Commit, change.Local = "", false
	origin, _ := Git(ctx, dir, "config", "--get", "remote.origin.url")
	if origin != "" {
		wanted := change.Ref
		if !change.branch() {
			wanted = cmp.Or(own, wanted)
		}
		commit, err := fetch(ctx, dir, wanted)
		if err == nil {
			change.Commit = commit
			return commit, nil
		}
		if listed, askErr := Git(ctx, dir, "ls-remote", "origin", change.Ref); askErr != nil || listed != "" || !change.branch() {
			if !change.branch() {
				err = fmt.Errorf("pull request %s: %w", change.Name, err)
			} else {
				err = fmt.Errorf("origin's %s: %w", change.Name, err)
			}
			return "", err
		}
	}
	if own == "" {
		var err error
		if own, err = Git(ctx, dir, "rev-parse", "--verify", "--quiet", change.Ref+"^{commit}"); err != nil {
			return "", errors.New("no branch " + change.Name + " here or on origin")
		}
	}
	change.Commit, change.Local = own, true
	return own, nil
}
