package sessionmove

import (
	"context"
	"path"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Refusals for the root folder of a workspace, which has no origin to carry
// its content.
var (
	ErrRootChanges = errors.New("the workspace folder has uncommitted files")
	ErrRootCommits = errors.New("the workspace folder has commits of this session")
)

// RepositoryState is one repository of a session of several, checked and not
// yet pushed.
type RepositoryState struct {
	Capture Capture
	// Published says origin already has everything here, so the repository
	// travels by its commit: it needs no push, whatever branch it is on.
	Published bool
	// WIP says the tip is a move's commit of the uncommitted work, made now or
	// by an earlier try that was cut short.
	WIP           bool
	DefaultBranch string
}

// InspectRepository checks that a move can carry one repository's checkout,
// writing nothing to it or to origin. One with work origin lacks must be on a
// branch of its own that this machine may push.
func InspectRepository(ctx context.Context, worktree string, exclude []string) (RepositoryState, error) {
	if err := FetchOrigin(ctx, worktree); err != nil {
		return RepositoryState{}, err
	}
	c, err := CaptureWorktree(ctx, CaptureOptions{Worktree: worktree, Exclude: exclude, AllowDetached: true})
	if err != nil {
		return RepositoryState{}, err
	}
	st := RepositoryState{Capture: c, WIP: c.Commit != ""}
	if c.Commit == "" {
		if st.Published, err = onOriginBranch(ctx, worktree, c.Base); err != nil {
			return RepositoryState{}, err
		}
	}
	if st.Published {
		subject, err := gitLine(ctx, worktree, "show", "-s", "--format=%s", c.Base)
		if err != nil {
			return RepositoryState{}, err
		}
		st.WIP = subject == WIPCommitSubject
		st.DefaultBranch, err = OriginDefaultBranch(ctx, worktree)
		return st, err
	}
	if c.Branch == "" {
		return RepositoryState{}, ErrDetachedHead
	}
	if st.DefaultBranch, err = RefuseDefaultBranch(ctx, worktree, ""); err != nil {
		return RepositoryState{}, err
	}
	if err := CheckPush(ctx, worktree, c, GitHubFileLimit); err != nil {
		return RepositoryState{}, err
	}
	return st, CheckPushAccess(ctx, worktree, c)
}

// onOriginBranch reports whether a branch origin has now contains commit. A
// tracking ref alone does not say so: it outlives a branch origin deleted.
func onOriginBranch(ctx context.Context, worktree, commit string) (bool, error) {
	out, err := runGit(ctx, worktree, nil, nil, "ls-remote", "--heads", "origin")
	if err != nil {
		return false, remoteError(err, out)
	}
	advertised := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		if id, ref, ok := strings.Cut(line, "\t"); ok {
			advertised[strings.TrimPrefix(ref, "refs/heads/")] = id
		}
	}
	out, err = runGit(ctx, worktree, nil, nil, "for-each-ref", "--contains", commit, "--format=%(objectname) %(refname)", "refs/remotes/origin/")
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

// OriginDefaultTip fetches origin into repo and returns its default branch
// and that branch's commit, for a repository the session never checked out.
func OriginDefaultTip(ctx context.Context, repo string) (branch, tip string, err error) {
	if err := FetchOrigin(ctx, repo); err != nil {
		return "", "", err
	}
	if branch, err = OriginDefaultBranch(ctx, repo); err != nil {
		return "", "", err
	}
	tip, ok := resolveRef(ctx, repo, "refs/remotes/origin/"+branch)
	if branch == "" || !ok {
		return "", "", ErrNoCommits
	}
	return branch, tip, nil
}

// CheckWorkspaceRoot refuses a workspace's root checkout that holds work of
// the session. Orchestrator keeps the root on this machine only, so nothing in
// it could travel. base is the commit the session's root started from.
func CheckWorkspaceRoot(ctx context.Context, worktree, base string, exclude []string) error {
	c, err := CaptureWorktree(ctx, CaptureOptions{Worktree: worktree, Exclude: exclude, AllowDetached: true})
	if err != nil {
		return err
	}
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
	ahead, err := gitLine(ctx, worktree, "rev-list", "--count", base+"..HEAD")
	if err != nil {
		return err
	}
	if ahead != "0" {
		return ErrRootCommits
	}
	return nil
}

// CheckPlaceBranch says whether PlaceBranch could place branch at tip in repo,
// which must have fetched origin already.
func CheckPlaceBranch(ctx context.Context, repo, branch, tip string) error {
	if _, err := runGit(ctx, repo, nil, nil, "cat-file", "-e", tip+"^{commit}"); err != nil {
		return errors.Errorf("%w: %s", ErrMissingCommit, tip)
	}
	_, err := placeableFrom(ctx, repo, branch, tip)
	return err
}
