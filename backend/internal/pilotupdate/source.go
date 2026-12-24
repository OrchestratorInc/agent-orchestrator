package pilotupdate

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// DefaultRepo is the fork that the pilot updates from.
const DefaultRepo = "https://github.com/georgeyhere/agent-orchestrator.git"

var fullSHA = regexp.MustCompile(`^[0-9a-f]{40}$`)

// RemoteHead returns the full commit of the branch on the remote. It does not
// download any files.
func RemoteHead(ctx context.Context, run Exec, repo, branch string) (string, error) {
	out, err := run(ctx, Cmd{Name: "git", Args: []string{"ls-remote", repo, "refs/heads/" + branch}, Env: cleanEnv("GIT_TERMINAL_PROMPT=0")})
	if err != nil {
		return "", errorf("cannot read %s of %s: %w", branch, repo, err)
	}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[1] == "refs/heads/"+branch && fullSHA.MatchString(fields[0]) {
			return fields[0], nil
		}
	}
	return "", errorf("the remote has no branch %q", branch)
}

func git(ctx context.Context, run Exec, dir string, args ...string) (string, error) {
	return run(ctx, Cmd{Dir: dir, Name: "git", Args: args, Env: cleanEnv("GIT_TERMINAL_PROMPT=0")})
}

// FetchSource makes sure src holds a clone of repo, fetches the branch, and
// returns the full commit that the fetch got. The build uses that commit and
// no other, even if the branch moves while the build runs.
func FetchSource(ctx context.Context, run Exec, src, repo, branch string) (string, error) {
	if _, err := os.Stat(filepath.Join(src, ".git")); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(src), 0o700); err != nil {
			return "", err
		}
		if _, err := git(ctx, run, filepath.Dir(src), "clone", "--no-checkout", repo, filepath.Base(src)); err != nil {
			return "", errorf("clone failed: %w", err)
		}
	} else if err != nil {
		return "", err
	}
	if _, err := git(ctx, run, src, "fetch", "--prune", "origin", branch); err != nil {
		return "", errorf("fetch failed: %w", err)
	}
	sha, err := git(ctx, run, src, "rev-parse", "--verify", "FETCH_HEAD^{commit}")
	if err != nil || !fullSHA.MatchString(strings.TrimSpace(sha)) {
		return "", errorf("the fetch did not give a commit")
	}
	return strings.TrimSpace(sha), nil
}

// IsDescendant reports whether target contains current. It returns false and no
// error when current is not an ancestor, for example after a forced push. It
// returns an error when git cannot decide, for example when current is not in
// the clone at all.
func IsDescendant(ctx context.Context, run Exec, src, current, target string) (bool, error) {
	if _, err := git(ctx, run, src, "cat-file", "-e", current+"^{commit}"); err != nil {
		return false, errorf("the running commit %s is not in the source clone", short(current))
	}
	_, err := git(ctx, run, src, "merge-base", "--is-ancestor", current, target)
	if err == nil {
		return true, nil
	}
	if ExitCode(err) == 1 {
		return false, nil
	}
	return false, err
}

// Checkout puts the work tree on the commit and checks that it holds no change.
func Checkout(ctx context.Context, run Exec, src, sha string) error {
	if _, err := git(ctx, run, src, "checkout", "--detach", "--force", sha); err != nil {
		return errorf("checkout failed: %w", err)
	}
	out, err := git(ctx, run, src, "status", "--porcelain")
	if err != nil {
		return err
	}
	if strings.TrimSpace(out) != "" {
		return errorf("the source clone holds local changes; delete %s and run again", src)
	}
	return nil
}
