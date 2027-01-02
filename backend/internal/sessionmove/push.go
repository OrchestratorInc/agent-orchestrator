package sessionmove

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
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

// IndexLockedError reports the lock of a git command that runs in the worktree, or that one left behind.
type IndexLockedError struct{ Lock string }

func (e *IndexLockedError) Error() string { return "the index is locked: " + e.Lock }

// pushedRef names the commit PushBranch last made of branch's uncommitted work:
// proof that what origin has up to it came from here.
func pushedRef(branch string) string { return "refs/ao/moved/" + url.PathEscape(branch) }

// exportedRef names the branch the worktree's last export pushed, for this worktree alone.
const exportedRef = "refs/worktree/ao-exported"

// markExported records ref as the branch exported last; "" forgets it.
func markExported(ctx context.Context, worktree, ref string) error {
	args := []string{"symbolic-ref", exportedRef, ref}
	if ref == "" {
		args = []string{"symbolic-ref", "-d", exportedRef}
	}
	_, err := runGit(ctx, worktree, nil, nil, args...)
	return err
}

// markPushed records commit for SettlePushed; "" forgets the one there.
func markPushed(ctx context.Context, worktree, branch, commit string) error {
	args := []string{"update-ref", "-d", pushedRef(branch)}
	if commit != "" {
		args = []string{"update-ref", pushedRef(branch), commit}
	}
	_, err := runGit(ctx, worktree, nil, nil, args...)
	return err
}

// PushBranch publishes c to origin's branch for AO Cloud, which continues from
// origin/<branch>. The worktree, its index and its branch stay as they are
// until SettlePushed, so a move that ends before leaves them untouched. It
// never force-pushes.
func PushBranch(ctx context.Context, worktree string, c Capture, maxFileBytes int64) error {
	if err := CheckPush(ctx, worktree, c, maxFileBytes); err != nil {
		return err
	}
	earlierBranch, _ := gitLine(ctx, worktree, "symbolic-ref", "-q", exportedRef)
	if err := markExported(ctx, worktree, "refs/heads/"+c.Branch); err != nil {
		return err
	}
	earlier, _ := resolveRef(ctx, worktree, pushedRef(c.Branch))
	// Before the push: one cut short may have reached origin.
	if err := markPushed(ctx, worktree, c.Branch, c.Commit); err != nil {
		return err
	}
	tip := c.Tip()
	ref := "refs/heads/" + c.Branch
	if _, err := runRemoteGit(ctx, worktree, "push", "--porcelain", "--progress", "--no-verify", "origin", tip+":"+ref); err != nil {
		refused := errors.Is(err, ErrRemoteAhead) || errors.Is(err, ErrRemoteRejected) || errors.Is(err, ErrRemoteAuth)
		if marked, _ := resolveRef(ctx, worktree, pushedRef(c.Branch)); refused && marked == c.Commit {
			// Origin still has what an earlier export pushed.
			if err := errors.Join(markPushed(ctx, worktree, c.Branch, earlier), markExported(ctx, worktree, earlierBranch)); err != nil {
				return err
			}
		}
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
// only what the move did not take. A worktree with a commit or staged content
// the move does not have, on another branch than it exported, or whose work
// never reached origin, stays as it is. An unfinished merge or rebase is
// ErrOperationInProgress: git can call such a folder clean, and the archive
// would remove it.
func SettlePushed(ctx context.Context, worktree string) error {
	if repositoryGone(worktree) {
		return nil
	}
	if err := refuseOperation(ctx, worktree); err != nil {
		return err
	}
	branch, err := exportedBranch(ctx, worktree)
	if err != nil || branch == "" {
		return err
	}
	pushed, err := readRef(ctx, worktree, pushedRef(branch))
	if err != nil || pushed == "" {
		return err
	}
	if arrived, err := onOrigin(ctx, worktree, branch, pushed); err != nil || !arrived {
		return err
	}
	if err := adoptPushed(ctx, worktree, branch, pushed); err != nil {
		return err
	}
	return markPushed(ctx, worktree, branch, "")
}

// repositoryGone reports whether nothing is left to settle: no folder, no .git
// in it, or a .git file that names a folder that is gone. Any other trouble
// git has with the worktree can pass.
func repositoryGone(worktree string) bool {
	dotGit := filepath.Join(worktree, ".git")
	info, err := os.Stat(dotGit)
	if err != nil || info.IsDir() {
		return errors.Is(err, os.ErrNotExist)
	}
	data, _ := os.ReadFile(dotGit)
	dir, ok := strings.CutPrefix(strings.TrimSpace(string(data)), "gitdir: ")
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(worktree, dir)
	}
	_, err = os.Stat(dir)
	return ok && errors.Is(err, os.ErrNotExist)
}

// exportedBranch returns the branch the worktree is on, or "" when its last export pushed another.
func exportedBranch(ctx context.Context, worktree string) (string, error) {
	head, err := symbolicRef(ctx, worktree, "HEAD")
	if err != nil {
		return "", err
	}
	exported, err := symbolicRef(ctx, worktree, exportedRef)
	if err != nil || exported != head {
		return "", err
	}
	return strings.TrimPrefix(head, "refs/heads/"), nil
}

// lockMark is what this package writes in an index lock. settling lets one
// call hold such a lock at a time, so one found is from a daemon that stopped.
const lockMark = "Orchestrator settles a session that moved\n"

var settling sync.Mutex

// lockIndex takes git's own lock of index.
func lockIndex(index string) (release func(), err error) {
	name := index + ".lock"
	release = func() { _ = os.Remove(name) }
	lock, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if errors.Is(err, os.ErrExist) {
		if left, _ := os.ReadFile(name); string(left) == lockMark {
			return release, nil
		}
		return nil, &IndexLockedError{Lock: name}
	}
	if err != nil {
		return nil, errors.Errorf("lock the index: %w", err)
	}
	_, err = lock.WriteString(lockMark)
	if err = errors.Join(err, lock.Close()); err != nil {
		release()
		return nil, errors.Errorf("lock the index: %w", err)
	}
	return release, nil
}

// adoptPushed moves the branch and the index to pushed unless that would lose
// something. It holds git's own lock of the index meanwhile, so nothing is
// staged, committed or switched between the check and the change.
func adoptPushed(ctx context.Context, worktree, branch, pushed string) error {
	settling.Lock()
	defer settling.Unlock()
	index, err := indexFile(ctx, worktree)
	if err != nil {
		return err
	}
	release, err := lockIndex(index)
	if err != nil {
		return err
	}
	defer release()
	if now, err := exportedBranch(ctx, worktree); err != nil || now != branch {
		return err
	}
	if err := refuseOperation(ctx, worktree); err != nil {
		return err
	}
	base, err := gitLine(ctx, worktree, "rev-parse", pushed+"^1")
	if err != nil {
		return err
	}
	ref := "refs/heads/" + branch
	tip, err := gitLine(ctx, worktree, "rev-parse", "--verify", ref)
	if err != nil || tip != base && tip != pushed {
		return err
	}
	staged, behind, err := stagedSince(ctx, worktree, base, pushed)
	if err != nil || staged && (tip != pushed || len(behind) == 0) {
		return err
	}
	settled, cleanup, err := copyIndex(ctx, worktree)
	if err != nil {
		return err
	}
	defer cleanup()
	if tip != pushed {
		if _, err := runGit(ctx, worktree, nil, nil, "update-ref", "-m", "ao move: WIP commit", ref, pushed, base); err != nil {
			return errors.Errorf("%w: %w", ErrBranchMoved, err)
		}
	}
	reset, paths := []string{"--literal-pathspecs", "-c", "core.splitIndex=false", "reset", "-q"}, io.Reader(nil)
	if staged {
		// An earlier try moved the branch alone; what was staged since stays.
		reset, paths = append(reset, "--pathspec-from-file=-", "--pathspec-file-nul"), strings.NewReader(strings.Join(behind, "\x00"))
	}
	if _, err := runGit(ctx, worktree, []string{"GIT_INDEX_FILE=" + settled}, paths, reset...); err != nil {
		return err
	}
	return replaceIndex(index, settled)
}

// replaceIndex puts the index at from in place of index, whose lock is held.
func replaceIndex(index, from string) error {
	mode := os.FileMode(0o644)
	if info, err := os.Stat(index); err == nil {
		mode = info.Mode().Perm()
	}
	next, err := os.OpenFile(index+".ao-settled", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if err := copyIndexTo(next, from); err != nil {
		_ = os.Remove(next.Name())
		return err
	}
	return os.Rename(next.Name(), index)
}

// stagedSince reports whether the index holds a version of a file that is
// neither in base nor in pushed, and which other files are not as in pushed.
// One that takes the place of such a version's folder, or is in a folder where
// that version is a file, is left out: the index cannot hold both.
func stagedSince(ctx context.Context, worktree, base, pushed string) (staged bool, behind []string, err error) {
	unlikeBase, kept := map[string]bool{}, []string{}
	for _, commit := range []string{base, pushed} {
		out, err := runGit(ctx, worktree, nil, nil, "diff", "--cached", "--name-only", "--no-renames", "-z", commit, "--")
		if err != nil {
			return false, nil, err
		}
		for _, path := range strings.Split(strings.TrimSuffix(out, "\x00"), "\x00") {
			switch {
			case path == "":
			case commit == base:
				unlikeBase[path] = true
			case unlikeBase[path]:
				kept = append(kept, path)
			default:
				behind = append(behind, path)
			}
		}
	}
	behind = slices.DeleteFunc(behind, func(path string) bool {
		return slices.ContainsFunc(kept, func(other string) bool {
			return strings.HasPrefix(other, path+"/") || strings.HasPrefix(path, other+"/")
		})
	})
	return len(kept) > 0, behind, nil
}

// onOrigin reports whether origin's branch has commit. Whoever continues the
// branch may have pushed more on top of it.
func onOrigin(ctx context.Context, worktree, branch, commit string) (bool, error) {
	remote, err := originTip(ctx, worktree, branch)
	if err != nil || remote == "" {
		return false, err
	}
	if contains(ctx, worktree, remote, commit) {
		return true, nil
	}
	tracking := "refs/remotes/origin/" + branch
	if _, err := runRemoteGit(ctx, worktree, "fetch", "--progress", "origin", "+refs/heads/"+branch+":"+tracking); err != nil {
		return false, err
	}
	_, err = runGit(ctx, worktree, nil, nil, "merge-base", "--is-ancestor", commit, tracking)
	if saysNo(err) {
		return false, nil
	}
	return err == nil, err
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
