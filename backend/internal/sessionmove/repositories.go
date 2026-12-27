package sessionmove

import (
	"cmp"
	"context"
	"path"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Refusals for the root folder of a workspace.
var (
	ErrRootChanges = errors.New("the workspace folder has uncommitted files")
	ErrRootCommits = errors.New("the workspace folder has commits of this session")
)

// UnpushedBranchError refuses a move that would leave commits behind on a branch.
type UnpushedBranchError struct{ Branch string }

func (e *UnpushedBranchError) Error() string {
	return e.Branch + " has commits origin does not, and is not checked out"
}

// RefuseUnpushedBranch refuses a checkout off branch while branch holds work neither the checkout nor origin ever had.
func RefuseUnpushedBranch(ctx context.Context, worktree, branch string) error {
	tip, ok := resolveRef(ctx, worktree, "refs/heads/"+branch)
	if branch == "" || !ok {
		return ctx.Err()
	}
	carried := func() (bool, error) {
		out, err := runGit(ctx, worktree, nil, nil, "rev-list", "-n", "1", tip, "--not", "HEAD", "--remotes=origin")
		return strings.TrimSpace(out) == "", err
	}
	if done, err := carried(); err != nil || done {
		return err
	}
	if err := FetchOrigin(ctx, worktree); err != nil {
		return err
	}
	if done, err := carried(); err != nil || done {
		return err
	}
	if merged, err := inDefaultBranch(ctx, worktree, tip); err != nil || merged {
		return err
	}
	return &UnpushedBranchError{Branch: branch}
}

// inDefaultBranch finds a squash-merged branch, whose own commits origin no longer shows, by merging it changing nothing.
func inDefaultBranch(ctx context.Context, worktree, commit string) (bool, error) {
	branch, err := advertisedDefaultBranch(ctx, worktree)
	if err != nil || branch == "" {
		return false, err
	}
	base := "refs/remotes/origin/" + branch
	tree, err := gitLine(ctx, worktree, "rev-parse", "-q", "--verify", base+"^{tree}")
	if err != nil {
		return false, ctx.Err()
	}
	// A conflict, or a git older than 2.38, fails here and counts as not merged.
	merged, err := gitLine(ctx, worktree, "merge-tree", "--write-tree", base, commit)
	return err == nil && merged == tree, ctx.Err()
}

// RefuseOriginAhead refuses to move a checkout at tip on branch when origin's branch has commits tip lacks; the checkout must be fetched.
func RefuseOriginAhead(ctx context.Context, worktree, branch, tip string) error {
	line, err := gitLine(ctx, worktree, "ls-remote", "origin", "refs/heads/"+branch)
	if err != nil {
		return remoteError(err, "")
	}
	remote, _, _ := strings.Cut(line, "\t")
	if remote == "" || remote == tip {
		return nil
	}
	if _, err := runGit(ctx, worktree, nil, nil, "merge-base", "--is-ancestor", remote, tip); err != nil {
		return cmp.Or(ctx.Err(), ErrRemoteAhead)
	}
	return nil
}

// RepositoryState is one checked repository of a session of several.
type RepositoryState struct {
	Capture   Capture
	Published bool
	// BranchPublished says origin has the branch of a Published checkout.
	BranchPublished bool
	WIP             bool
	DefaultBranch   string
}

// InspectRepository checks that a move can carry a checkout, writing nothing to it or to origin.
// The caller discards the state's capture when opts.Temporary is set.
func InspectRepository(ctx context.Context, opts CaptureOptions) (_ RepositoryState, err error) {
	worktree := opts.Worktree
	if err := FetchOrigin(ctx, worktree); err != nil {
		return RepositoryState{}, err
	}
	opts.AllowDetached = true
	c, err := CaptureWorktree(ctx, opts)
	if err != nil {
		return RepositoryState{}, err
	}
	defer func() {
		if err != nil {
			c.Discard()
		}
	}()
	st := RepositoryState{Capture: c, WIP: c.Commit != ""}
	// A fetch does not refresh the cached default branch.
	if st.DefaultBranch, err = advertisedDefaultBranch(ctx, worktree); err != nil {
		return RepositoryState{}, err
	}
	if c.Commit == "" {
		branches, err := originBranches(ctx, worktree)
		if err != nil {
			return RepositoryState{}, err
		}
		if st.Published, err = onOriginBranch(ctx, worktree, c.Base, branches); err != nil {
			return RepositoryState{}, err
		}
		st.BranchPublished = branches[c.Branch] != ""
	}
	if st.Published {
		subject, err := gitLine(ctx, worktree, "show", "-s", "--format=%s", c.Base)
		if err != nil {
			return RepositoryState{}, err
		}
		st.WIP = subject == WIPCommitSubject
		return st, nil
	}
	if c.Branch == "" {
		return RepositoryState{}, ErrDetachedHead
	}
	if c.Branch == st.DefaultBranch {
		return RepositoryState{}, errors.Errorf("%w: %s", ErrDefaultBranch, c.Branch)
	}
	if _, err := RefuseDefaultBranch(ctx, worktree, ""); err != nil {
		return RepositoryState{}, err
	}
	if err := CheckPush(ctx, worktree, c, GitHubFileLimit); err != nil {
		return RepositoryState{}, err
	}
	return st, CheckPushAccess(ctx, worktree, c)
}

// originBranches asks origin, as a tracking ref outlives a branch origin deleted.
func originBranches(ctx context.Context, worktree string) (map[string]string, error) {
	out, err := runGit(ctx, worktree, nil, nil, "ls-remote", "--heads", "origin")
	if err != nil {
		return nil, remoteError(err, out)
	}
	advertised := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		if id, ref, ok := strings.Cut(line, "\t"); ok {
			advertised[strings.TrimPrefix(ref, "refs/heads/")] = id
		}
	}
	return advertised, nil
}

func onOriginBranch(ctx context.Context, worktree, commit string, advertised map[string]string) (bool, error) {
	out, err := runGit(ctx, worktree, nil, nil, "for-each-ref", "--contains", commit, "--format=%(objectname) %(refname)", "refs/remotes/origin/")
	if err != nil {
		return false, err
	}
	for _, line := range strings.Split(out, "\n") {
		id, ref, ok := strings.Cut(line, " ")
		if ok && advertised[strings.TrimPrefix(ref, "refs/remotes/origin/")] == id {
			return true, nil
		}
	}
	return false, nil
}

// OriginDefaultTip fetches origin and returns its default branch and that branch's commit.
func OriginDefaultTip(ctx context.Context, repo string) (branch, tip string, err error) {
	if err := FetchOrigin(ctx, repo); err != nil {
		return "", "", err
	}
	if branch, err = advertisedDefaultBranch(ctx, repo); err != nil {
		return "", "", err
	}
	tip, ok := resolveRef(ctx, repo, "refs/remotes/origin/"+branch)
	if branch == "" || !ok {
		return "", "", ErrNoCommits
	}
	return branch, tip, nil
}

// CheckWorkspaceRoot refuses a workspace root that holds work, as it has no origin to travel by.
func CheckWorkspaceRoot(ctx context.Context, worktree, branch, base string, exclude []string) error {
	c, err := CaptureWorktree(ctx, CaptureOptions{Worktree: worktree, Exclude: exclude, AllowDetached: true, Temporary: true})
	if err != nil {
		return err
	}
	defer c.Discard()
	if len(c.Changes) > 0 {
		paths := make([]string, 0, len(c.Changes))
		for _, ch := range c.Changes {
			paths = append(paths, path.Clean(ch.Path))
		}
		return errors.Errorf("%w: %s", ErrRootChanges, strings.Join(paths, ", "))
	}
	if base == "" {
		return nil
	}
	args := []string{"rev-list", "--count", "HEAD", "^" + base}
	if tip, ok := resolveRef(ctx, worktree, "refs/heads/"+branch); ok && branch != "" {
		args = append(args, tip)
	}
	ahead, err := gitLine(ctx, worktree, args...)
	if err != nil {
		return err
	}
	if ahead != "0" {
		return ErrRootCommits
	}
	return nil
}

// CheckPlaceBranch says whether PlaceBranch could place branch at tip; repo must be fetched.
func CheckPlaceBranch(ctx context.Context, repo, branch, tip string) error {
	if _, err := runGit(ctx, repo, nil, nil, "cat-file", "-e", tip+"^{commit}"); err != nil {
		return errors.Errorf("%w: %s", ErrMissingCommit, tip)
	}
	_, err := placeableFrom(ctx, repo, branch, tip)
	return err
}
