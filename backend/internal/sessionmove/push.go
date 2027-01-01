package sessionmove

import (
	"context"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// GitHubFileLimit is the largest file GitHub accepts in a push.
const GitHubFileLimit = 100 << 20

// Refusals from PushBranch.
var (
	ErrRemoteAhead    = errors.New("origin's branch has commits this machine does not")
	ErrFileTooLarge   = errors.New("a file is over the push limit")
	ErrLFSObjects     = errors.New("the move includes Git LFS files")
	ErrPushNotVisible = errors.New("origin does not show the pushed commit")
	ErrBranchMoved    = errors.New("the local branch moved after the capture")
	// ErrSubmoduleUnpushed: the branch points a submodule at a commit its
	// remote does not have, which the target could not check out.
	ErrSubmoduleUnpushed = errors.New("a submodule commit is not on its remote")
)

// FileTooLargeError lists the files over the push limit.
type FileTooLargeError struct {
	Limit int64
	Files []Blob
}

func (e *FileTooLargeError) Error() string {
	return fmt.Sprintf("%v (%d bytes): %v", ErrFileTooLarge, e.Limit, e.Files)
}

func (e *FileTooLargeError) Unwrap() error { return ErrFileTooLarge }

// pushedRef names the commit PushBranch last made of branch's uncommitted work:
// proof that what origin has up to it came from here.
func pushedRef(branch string) string { return "refs/ao/moved/" + url.PathEscape(branch) }

// PushBranch publishes c to origin's branch for AO Cloud, which continues from
// origin/<branch>. The worktree, its index and its branch stay as they are
// until SettlePushed, so a move that ends before leaves them untouched. It
// never force-pushes.
func PushBranch(ctx context.Context, worktree string, c Capture, maxFileBytes int64) error {
	if err := CheckPush(ctx, worktree, c, maxFileBytes); err != nil {
		return err
	}
	record := []string{"update-ref", "-d", pushedRef(c.Branch)}
	if c.Commit != "" {
		record = []string{"update-ref", pushedRef(c.Branch), c.Commit}
	}
	if _, err := runGit(ctx, worktree, nil, nil, record...); err != nil {
		return err
	}
	tip := c.Tip()
	ref := "refs/heads/" + c.Branch
	if _, err := runRemoteGit(ctx, worktree, "push", "--porcelain", "--progress", "--no-verify", "origin", tip+":"+ref); err != nil {
		if errors.Is(err, ErrRemoteAhead) {
			return errors.Errorf("%w: %s", ErrRemoteAhead, c.Branch)
		}
		return err
	}
	remote, err := originTip(ctx, worktree, c.Branch)
	if err != nil {
		return err
	}
	if remote != tip {
		return errors.Errorf("%w: origin has %q, want %s", ErrPushNotVisible, remote, tip)
	}
	return nil
}

// SettlePushed moves the worktree's branch and index to the commit PushBranch
// made of its uncommitted work, once the move is final: what is left then is
// only what the move did not take.
func SettlePushed(ctx context.Context, worktree string) error {
	branch, err := gitLine(ctx, worktree, "symbolic-ref", "-q", "--short", "HEAD")
	if err != nil {
		return ctx.Err()
	}
	pushed, ok := resolveRef(ctx, worktree, pushedRef(branch))
	if !ok {
		return ctx.Err()
	}
	base, err := gitLine(ctx, worktree, "rev-parse", pushed+"^1")
	if err != nil {
		return err
	}
	ref := "refs/heads/" + branch
	if tip, _ := resolveRef(ctx, worktree, ref); tip != pushed {
		if _, err := runGit(ctx, worktree, nil, nil, "update-ref", "-m", "ao move: WIP commit", ref, pushed, base); err != nil {
			return errors.Errorf("%w: %w", ErrBranchMoved, err)
		}
	}
	if _, err := runGit(ctx, worktree, nil, nil, "reset", "-q"); err != nil {
		return err
	}
	_, err = runGit(ctx, worktree, nil, nil, "update-ref", "-d", pushedRef(branch), pushed)
	return err
}

func originTip(ctx context.Context, worktree, branch string) (string, error) {
	line, err := runRemoteGit(ctx, worktree, "ls-remote", "origin", "refs/heads/"+branch)
	id, _, _ := strings.Cut(line, "\t")
	return id, err
}

// pushAccessTimeout bounds the dry run, so an unreachable origin fails the preview instead of stalling it.
var pushAccessTimeout = 30 * time.Second

// CheckPushAccess dry-runs pushing c to origin, refusing as PushBranch would but writing nothing.
func CheckPushAccess(ctx context.Context, worktree string, c Capture) error {
	dryRun, cancel := context.WithTimeout(ctx, pushAccessTimeout)
	defer cancel()
	ref := "refs/heads/" + c.Branch
	_, err := runRemoteGit(dryRun, worktree, "push", "--dry-run", "--porcelain", "--no-verify", "origin", c.Tip()+":"+ref)
	if err == nil {
		return nil
	}
	if ctx.Err() == nil && errors.Is(dryRun.Err(), context.DeadlineExceeded) {
		return errors.Errorf("%w: no answer within %s", ErrRemoteUnreachable, pushAccessTimeout)
	}
	if errors.Is(err, ErrRemoteAhead) {
		return errors.Errorf("%w: %s", ErrRemoteAhead, c.Branch)
	}
	return err
}

// ReleaseBranch detaches the worktree's HEAD where it stands, so the branch a
// move handed to AO Cloud is no longer checked out here. Files the move left
// behind, such as an untracked .env, stay as they are; the archive then keeps
// the worktree for them without holding the branch, and the session can move
// back here later.
func ReleaseBranch(ctx context.Context, worktree string) error {
	_, err := runGit(ctx, worktree, nil, nil, "switch", "--quiet", "--detach")
	return err
}

// CheckoutBranch puts the worktree on branch, keeping files the switch does not touch.
func CheckoutBranch(ctx context.Context, worktree, branch string) error {
	_, err := runGit(ctx, worktree, nil, nil, "switch", "--quiet", branch)
	return err
}

// CheckPush returns the refusal PushBranch would give c before pushing: Git
// LFS files, files over maxFileBytes, or submodule commits not on their
// remote, in commits origin does not have.
func CheckPush(ctx context.Context, worktree string, c Capture, maxFileBytes int64) error {
	big, lfs, err := unpushedBlobs(ctx, worktree, c.Tip(), maxFileBytes)
	if err != nil {
		return err
	}
	if len(lfs) > 0 {
		// ponytail: refuses LFS; upload with `git lfs push origin <tip>` once git-lfs is a dependency.
		return errors.Errorf("%w: %s", ErrLFSObjects, strings.Join(lfs, ", "))
	}
	if len(big) > 0 {
		return &FileTooLargeError{Limit: maxFileBytes, Files: big}
	}
	subs, err := unpushedSubmodules(ctx, worktree, c.Tip())
	if err != nil {
		return err
	}
	if len(subs) > 0 {
		return errors.Errorf("%w: %s", ErrSubmoduleUnpushed, strings.Join(subs, ", "))
	}
	return nil
}

// unpushedSubmodules lists the submodules that commits origin lacks point at
// a commit the submodule's remote does not have. A push sends only this
// repository, so the target could not check those commits out.
func unpushedSubmodules(ctx context.Context, worktree, tip string) ([]string, error) {
	// -z keeps paths unquoted: each entry is ":<modes> <ids> <status>" then the path.
	out, err := runGit(ctx, worktree, nil, nil, "log", "--format=", "--raw", "-z", "--no-abbrev", "--no-renames", tip, "--not", "--remotes=origin")
	if err != nil {
		return nil, err
	}
	// Newest first, so the first gitlink seen for a path is the one the tip has.
	pointers := map[string]string{}
	var paths []string
	tokens := strings.Split(out, "\x00")
	for i := 0; i+1 < len(tokens); i++ {
		meta := strings.TrimLeft(tokens[i], "\n")
		if !strings.HasPrefix(meta, ":") {
			continue
		}
		path := tokens[i+1]
		i++
		fields := strings.Fields(meta)
		if len(fields) < 5 || fields[1] != "160000" || fields[4] == "D" {
			continue
		}
		if _, seen := pointers[path]; !seen {
			pointers[path] = fields[3]
			paths = append(paths, path)
		}
	}
	var missing []string
	for _, path := range paths {
		dir := filepath.Join(worktree, path)
		// ponytail: a submodule that is not checked out here cannot be checked; it is let through.
		if _, err := gitLine(ctx, dir, "rev-parse", "--git-dir"); err != nil {
			continue
		}
		published, err := onRemote(ctx, dir, pointers[path])
		if err != nil {
			return nil, err
		}
		if !published {
			missing = append(missing, path)
		}
	}
	return missing, nil
}

// onRemote reports whether a remote-tracking ref of the repository in dir
// contains commit, fetching once before saying no.
func onRemote(ctx context.Context, dir, commit string) (bool, error) {
	contains := func() bool {
		out, err := runGit(ctx, dir, nil, nil, "for-each-ref", "--contains", commit, "--format=%(refname)", "refs/remotes/")
		return err == nil && strings.TrimSpace(out) != ""
	}
	if contains() {
		return true, nil
	}
	if _, err := runRemoteGit(ctx, dir, "fetch", "--progress", "origin"); err != nil {
		return false, err
	}
	return contains(), nil
}
