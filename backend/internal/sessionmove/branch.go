package sessionmove

import (
	"context"
	"os/exec"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Refusals from ImportBranch.
var (
	ErrMissingCommit    = errors.New("origin does not have the moved commit")
	ErrDiverged         = errors.New("the branch here has commits the moved branch does not")
	ErrBranchCheckedOut = errors.New("the branch is checked out in a worktree here")
)

// originHeads fetches every origin branch, whatever refspec the clone has
// (a --single-branch clone fetches only one).
const originHeads = "+refs/heads/*:refs/remotes/origin/*"

// FetchOrigin fetches every origin branch into repo.
func FetchOrigin(ctx context.Context, repo string) error {
	_, err := runRemoteGit(ctx, repo, "fetch", "--progress", "origin", originHeads)
	return err
}

// ImportBranch fetches origin and makes branch in repo point at tip, which
// AO Cloud pushed. It only creates or fast-forwards the branch, as PlaceBranch.
func ImportBranch(ctx context.Context, repo, branch, tip string, record func(was string) error) error {
	if err := FetchOrigin(ctx, repo); err != nil {
		return err
	}
	if _, err := runGit(ctx, repo, nil, nil, "cat-file", "-e", tip+"^{commit}"); err != nil {
		return errors.Errorf("%w: %s", ErrMissingCommit, tip)
	}
	return PlaceBranch(ctx, repo, branch, tip, record)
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
	if err := RefuseCheckedOut(ctx, repo, branch); err != nil {
		return err
	}
	local, ok := resolveRef(ctx, repo, "refs/heads/"+branch)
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

// resolveRef returns the commit ref names, and false when it does not exist.
func resolveRef(ctx context.Context, repo, ref string) (string, bool) {
	id, err := gitLine(ctx, repo, "rev-parse", "-q", "--verify", ref)
	return id, err == nil
}

// PlaceBranch creates branch at tip, or fast-forwards it. Before it takes the
// branch it records the commit it is at, "" when there is none. It refuses a
// branch with commits tip lacks, and one checked out in a worktree, whose files
// would no longer match it.
func PlaceBranch(ctx context.Context, repo, branch, tip string, record func(was string) error) error {
	was, err := placeableFrom(ctx, repo, branch, tip)
	if err != nil {
		return err
	}
	if err := record(was); err != nil || was == tip {
		return err
	}
	_, err = runGit(ctx, repo, nil, nil, "update-ref", "--create-reflog", "-m", placedMessage, "refs/heads/"+branch, tip, was)
	return err
}

// placedMessage is what PlaceBranch leaves in the branch's reflog.
const placedMessage = "ao move: place"

// UnplaceBranch puts branch back where PlaceBranch found it. One no longer at
// tip stays: it was never placed, or has moved on since. So does one whose
// reflog lacks PlaceBranch's entry, as in another repository that took this
// one's path. It refuses one a worktree has checked out.
func UnplaceBranch(ctx context.Context, repo, branch, tip, was string) error {
	at, err := gitLine(ctx, repo, "rev-parse", "-q", "--verify", "refs/heads/"+branch)
	var exit *exec.ExitError
	if err != nil && (!errors.As(err, &exit) || exit.ExitCode() != 1) {
		return err
	}
	if at != tip {
		return ctx.Err()
	}
	log, err := runGit(ctx, repo, nil, nil, "-c", "log.showSignature=false", "reflog", "show", "--format=%H %gs", "refs/heads/"+branch, "--")
	if err != nil || !slices.Contains(strings.Split(log, "\n"), tip+" "+placedMessage) {
		return err
	}
	if err := RefuseCheckedOut(ctx, repo, branch); err != nil {
		return err
	}
	args := []string{"update-ref", "refs/heads/" + branch, was, tip}
	if was == "" {
		args = []string{"update-ref", "-d", "refs/heads/" + branch, tip}
	}
	_, err = runGit(ctx, repo, nil, nil, args...)
	return err
}

func placeableFrom(ctx context.Context, repo, branch, tip string) (string, error) {
	if err := RefuseCheckedOut(ctx, repo, branch); err != nil {
		return "", err
	}
	cur, ok := resolveRef(ctx, repo, "refs/heads/"+branch)
	if !ok || cur == tip {
		return cur, nil
	}
	if _, err := runGit(ctx, repo, nil, nil, "merge-base", "--is-ancestor", cur, tip); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 1 {
			return "", errors.Errorf("%w: %s", ErrDiverged, branch)
		}
		return "", err
	}
	return cur, nil
}

// RefuseCheckedOut returns ErrBranchCheckedOut when a worktree of repo has branch checked out.
func RefuseCheckedOut(ctx context.Context, repo, branch string) error {
	ref := "refs/heads/" + branch
	if _, err := runGit(ctx, repo, nil, nil, "check-ref-format", ref); err != nil {
		return errors.Errorf("branch %q: %w", branch, err)
	}
	list, err := runGit(ctx, repo, nil, nil, "worktree", "list", "--porcelain")
	if err != nil {
		return err
	}
	for _, line := range strings.Split(list, "\n") {
		if line == "branch "+ref {
			return errors.Errorf("%w: %s", ErrBranchCheckedOut, branch)
		}
	}
	return nil
}
