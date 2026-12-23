package sessionmove

import (
	"context"
	"os/exec"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Refusals from ImportBranch.
var (
	ErrMissingCommit    = errors.New("origin does not have the moved commit")
	ErrDiverged         = errors.New("the branch here has commits the moved branch does not")
	ErrBranchCheckedOut = errors.New("the branch is checked out in a worktree here")
	ErrNotRestored      = errors.New("the branch could not be put back where it was")
)

// originHeads fetches every origin branch, whatever refspec the clone has
// (a --single-branch clone fetches only one).
const originHeads = "+refs/heads/*:refs/remotes/origin/*"

// FetchOrigin fetches every origin branch into repo.
func FetchOrigin(ctx context.Context, repo string) error {
	out, err := runGit(ctx, repo, nil, nil, "fetch", "-q", "origin", originHeads)
	return remoteError(err, out)
}

// ImportBranch fetches origin and makes branch in repo point at tip, which
// AO Cloud pushed. It only creates or fast-forwards the branch, and returns
// the commit the branch was at for RestoreBranch.
func ImportBranch(ctx context.Context, repo, branch, tip string) (string, error) {
	if err := CheckImportTip(ctx, repo, branch, tip); err != nil {
		return "", err
	}
	return PlaceBranch(ctx, repo, branch, tip)
}

// CheckImportTip says whether ImportBranch could place tip on branch in repo,
// changing nothing but origin's refs.
func CheckImportTip(ctx context.Context, repo, branch, tip string) error {
	if err := FetchOrigin(ctx, repo); err != nil {
		return err
	}
	if _, err := runGit(ctx, repo, nil, nil, "cat-file", "-e", tip+"^{commit}"); err != nil {
		return errors.Errorf("%w: %s", ErrMissingCommit, tip)
	}
	_, err := checkPlace(ctx, repo, branch, tip)
	return err
}

// ErrLocalAhead reports a branch here with commits origin's lacks, which a
// move from AO Cloud could not fast-forward.
var ErrLocalAhead = errors.New("the branch here has commits origin's does not")

// CheckImportBranch says whether a move from AO Cloud could place branch in
// repo, changing nothing but origin's refs: it refuses a branch checked out in
// a worktree and one with commits origin's branch lacks.
func CheckImportBranch(ctx context.Context, repo, branch string) error {
	if err := FetchOrigin(ctx, repo); err != nil {
		return err
	}
	ref := "refs/heads/" + branch
	if _, err := runGit(ctx, repo, nil, nil, "check-ref-format", ref); err != nil {
		return errors.Errorf("branch %q: %w", branch, err)
	}
	if err := CheckBranchFree(ctx, repo, branch); err != nil {
		return err
	}
	local, ok := resolveRef(ctx, repo, ref)
	if !ok {
		return nil
	}
	// Without the branch on origin yet the export pushes it, and the import
	// then refuses a branch here it cannot fast-forward.
	remote, ok := resolveRef(ctx, repo, "refs/remotes/origin/"+branch)
	if !ok {
		return nil
	}
	ahead, err := gitLine(ctx, repo, "rev-list", "--count", remote+".."+local)
	if err != nil {
		return err
	}
	if ahead != "0" {
		return errors.Errorf("%w: %s", ErrLocalAhead, branch)
	}
	return nil
}

// CheckBranchFree refuses a branch checked out in one of repo's worktrees.
func CheckBranchFree(ctx context.Context, repo, branch string) error {
	list, err := runGit(ctx, repo, nil, nil, "worktree", "list", "--porcelain")
	if err != nil {
		return err
	}
	for _, line := range strings.Split(list, "\n") {
		if line == "branch refs/heads/"+branch {
			return errors.Errorf("%w: %s", ErrBranchCheckedOut, branch)
		}
	}
	return nil
}

// resolveRef returns the commit ref names, and false when it does not exist.
func resolveRef(ctx context.Context, repo, ref string) (string, bool) {
	id, err := gitLine(ctx, repo, "rev-parse", "-q", "--verify", ref)
	return id, err == nil
}

// PlaceBranch creates branch at tip, or fast-forwards it. It refuses a branch
// with commits tip lacks, and one checked out in a worktree, whose files would
// no longer match it. It returns the commit the branch was at, "" when new.
// When it fails, the branch is where it was unless the error is ErrNotRestored.
func PlaceBranch(ctx context.Context, repo, branch, tip string) (string, error) {
	cur, err := checkPlace(ctx, repo, branch, tip)
	if err != nil || cur == tip {
		return cur, err
	}
	ref := "refs/heads/" + branch
	_, err = runGit(ctx, repo, nil, nil, "update-ref", ref, tip, cur)
	if err != nil && ctx.Err() != nil {
		// Cancelling kills git, which may have moved the branch already.
		if now, _ := resolveRef(context.WithoutCancel(ctx), repo, ref); now == tip {
			if undo := RestoreBranch(ctx, repo, branch, tip, cur); undo != nil {
				err = errors.Join(err, errors.Errorf("%w: %v", ErrNotRestored, undo))
			}
		}
	}
	return cur, err
}

const restoreTimeout = 30 * time.Second

// RestoreBranch puts branch back at before, where ImportBranch found it,
// unless it has left tip or been checked out since. It runs even when ctx is
// cancelled.
func RestoreBranch(ctx context.Context, repo, branch, tip, before string) error {
	if before == tip {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), restoreTimeout)
	defer cancel()
	if err := CheckBranchFree(ctx, repo, branch); err != nil {
		return err
	}
	args := []string{"update-ref", "refs/heads/" + branch, before, tip}
	if before == "" {
		args = []string{"update-ref", "-d", "refs/heads/" + branch, tip}
	}
	_, err := runGit(ctx, repo, nil, nil, args...)
	return err
}

// checkPlace refuses what PlaceBranch refuses, and returns the commit branch
// is at, "" when it does not exist.
func checkPlace(ctx context.Context, repo, branch, tip string) (string, error) {
	ref := "refs/heads/" + branch
	if _, err := runGit(ctx, repo, nil, nil, "check-ref-format", ref); err != nil {
		return "", errors.Errorf("branch %q: %w", branch, err)
	}
	if err := CheckBranchFree(ctx, repo, branch); err != nil {
		return "", err
	}
	cur, err := gitLine(ctx, repo, "rev-parse", "-q", "--verify", ref)
	if ctx.Err() == nil && exitedWithOne(err) {
		return "", nil
	}
	if err != nil || cur == tip {
		return cur, err
	}
	if _, err := runGit(ctx, repo, nil, nil, "merge-base", "--is-ancestor", cur, tip); err != nil {
		if exitedWithOne(err) {
			return "", errors.Errorf("%w: %s", ErrDiverged, branch)
		}
		return "", err
	}
	return cur, nil
}

// exitedWithOne reports git's plain "no", as opposed to a failure to answer.
func exitedWithOne(err error) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() == 1
}
