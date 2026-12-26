package gitworktree

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/box"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Teardown used to unlink the session's directory inline, inside the request
// that asked for it. A worker checkout carries its build output with it:
// node_modules, target/, .venv, language server caches, none of it tracked by
// git and all of it deleted by `git worktree remove`. Measured on this repo's
// own sessions that is ~2s per 60,000 files, so a real session took tens of
// seconds to kill and a large one ran past the daemon's 60s REST timeout: the
// request context was cancelled mid-teardown, the handler answered 500, and the
// session was left half-dead (agent stopped, row still marked alive).
//
// Discarding splits the two halves apart. Moving the directory into a trash
// area next to it is a single rename, so the caller's teardown is done as soon
// as git agrees the worktree is gone; the unlinking itself runs on a background
// goroutine with nobody waiting on it. Nothing observable is deferred: once the
// rename lands, the worktree path is free for reuse and git's registration has
// already been pruned.
const discardedDirName = ".discarded"

// checkingDirName holds a worktree from the move until git reports it clean.
// Nothing in it is ever deleted, so one that cannot be put back stays there.
const checkingDirName = ".checking"

// discardedRoot is where discarded worktrees wait to be unlinked. It lives
// inside the managed root so the rename never crosses a filesystem boundary
// (which would silently turn the O(1) move back into a full copy), and is
// dot-prefixed so it cannot collide with a project id.
func (w *Workspace) discardedRoot() string {
	return filepath.Join(w.managedRoot, discardedDirName)
}

// discard moves path into dirName, one of the two roots above. It reports false
// when the move did not happen (the path is gone, the rename failed, or the
// directory could not be created), leaving the caller to fall back to deleting
// the path inline.
func (w *Workspace) discard(path, dirName string) (string, bool) {
	root := filepath.Join(w.managedRoot, dirName)
	if err := os.MkdirAll(root, 0o750); err != nil {
		return "", false
	}
	base := filepath.Base(path)
	name := base
	if dirName == checkingDirName {
		rel, err := filepath.Rel(w.managedRoot, path)
		if err != nil {
			return "", false
		}
		name = url.PathEscape(rel) // read back by recordedOrigin
	}
	for i := range 100 {
		stamped := fmt.Sprintf("%s-%d-%d", name, time.Now().UnixNano(), i)
		candidate := filepath.Join(root, stamped)
		if box.Root(path) != "" {
			// Still in the wall, for the git status that runs after the move.
			parent := filepath.Join(w.managedRoot, box.Dir, dirName+"-"+stamped)
			if err := os.MkdirAll(parent, 0o750); err != nil {
				return "", false
			}
			candidate = filepath.Join(parent, base)
		}
		if _, err := os.Lstat(candidate); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", false
		}
		if err := os.Rename(path, candidate); err != nil {
			removeWalledTrash(candidate)
			return "", false
		}
		return candidate, true
	}
	return "", false
}

// undiscard moves a discarded directory back to its original path. It is the
// rollback for a teardown that turned out to be refusable after the move. The
// directory must survive a refusal, exactly as it did when git itself declined
// to remove it. A process the agent left behind can recreate the path meanwhile,
// so whatever is there is moved aside first.
func (w *Workspace) undiscard(discarded, path string) error {
	if aside, err := movePathAside(path, ".recreated-"+time.Now().UTC().Format("20060102T150405Z")); err == nil {
		w.logf("gitworktree: %q was recreated while its worktree was being removed; moved that folder to %q", path, aside)
	}
	if err := os.Rename(discarded, path); err != nil {
		w.logf("gitworktree: could not restore discarded worktree %q to %q: %v", discarded, path, err)
		return errors.Errorf("gitworktree: could not move the worktree back to %q, its files are at %q: %w", path, discarded, err)
	}
	removeWalledTrash(discarded)
	return nil
}

// removeWalledTrash removes the emptied folder that held a discarded walled worktree.
func removeWalledTrash(discarded string) {
	if box.Root(discarded) != "" {
		_ = os.Remove(filepath.Dir(discarded))
	}
}

// removeInBackground unlinks a discarded directory off the caller's path. The
// work is tracked so tests (and shutdown) can wait for it; failures are logged
// rather than returned because no caller is left to act on them; a leftover
// under the discard root is swept on the next daemon start.
func (w *Workspace) removeInBackground(path string) {
	// Without its git link, a leftover cannot pass for a session that later reuses its path.
	_ = os.Remove(filepath.Join(path, ".git"))
	w.discards.Add(1)
	go func() {
		defer w.discards.Done()
		if err := removeAllWithRetry(context.Background(), path); err != nil {
			w.logf("gitworktree: could not remove discarded worktree %q: %v", path, err)
			return
		}
		removeWalledTrash(path)
	}()
}

// sweepDiscarded settles what a previous run left behind. A daemon that exits
// (or is killed) mid-removal would otherwise leak the directory forever: nothing
// else ever looks at this path again. A worktree git still has registered may
// hold uncommitted work, so it is put back or kept instead.
func (w *Workspace) sweepDiscarded() {
	for _, dirName := range []string{checkingDirName, discardedDirName} {
		roots, _ := filepath.Glob(filepath.Join(w.managedRoot, box.Dir, dirName+"-*"))
		for _, root := range append(roots, filepath.Join(w.managedRoot, dirName)) {
			entries, err := os.ReadDir(root)
			if err != nil {
				continue
			}
			if len(entries) == 0 {
				_ = os.Remove(root)
			}
			for _, entry := range entries {
				if entry.IsDir() {
					w.settleLeftover(filepath.Join(root, entry.Name()), dirName)
				}
			}
		}
	}
}

func (w *Workspace) settleLeftover(leftover, dirName string) {
	registered, known := leftoverOrigin(leftover)
	if dirName == discardedDirName {
		if known && registered == "" {
			w.removeInBackground(leftover)
			return
		}
		if moved, ok := w.discard(leftover, checkingDirName); ok {
			removeWalledTrash(leftover)
			leftover = moved
		}
	}
	// The session's agent can write the leftover's own files, so git's path only
	// confirms the one AO recorded.
	path := w.recordedOrigin(leftover)
	physical, _ := w.validateManagedPath(path)
	_, statErr := os.Lstat(filepath.Join(path, ".git"))
	if registered != path || physical != path || !errors.Is(statErr, os.ErrNotExist) {
		w.logf("gitworktree: kept worktree %q from an interrupted removal: it may hold uncommitted changes and cannot be put back safely", leftover)
		return
	}
	if err := w.undiscard(leftover, path); err == nil {
		w.logf("gitworktree: restored worktree %q after an interrupted removal", path)
	}
}

var discardStamp = regexp.MustCompile(`-\d+-\d+$`)

// recordedOrigin returns the path that discard moved a checking leftover from.
func (w *Workspace) recordedOrigin(leftover string) string {
	name := filepath.Base(leftover)
	if box.Root(leftover) != "" {
		name = strings.TrimPrefix(filepath.Base(filepath.Dir(leftover)), checkingDirName+"-")
	}
	rel, err := url.PathUnescape(discardStamp.ReplaceAllString(name, ""))
	if err != nil {
		return ""
	}
	return filepath.Join(w.managedRoot, rel)
}

// leftoverOrigin returns the path git has the leftover registered at, or "" when
// git no longer tracks it. known is false when that could not be read.
func leftoverOrigin(leftover string) (origin string, known bool) {
	data, err := readGitLink(filepath.Join(leftover, ".git"))
	if errors.Is(err, os.ErrNotExist) {
		return "", true
	}
	if err != nil {
		return "", false
	}
	admin := gitDirFrom(leftover, data)
	if admin == "" {
		return "", false
	}
	data, err = readGitLink(filepath.Join(admin, "gitdir"))
	if errors.Is(err, os.ErrNotExist) {
		// Only a repository that is there can have dropped the worktree.
		_, repoErr := os.Stat(filepath.Dir(filepath.Dir(admin)))
		return "", repoErr == nil
	}
	if err != nil {
		return "", false
	}
	gitFile := strings.TrimSpace(string(data))
	if !filepath.IsAbs(gitFile) {
		gitFile = filepath.Join(admin, gitFile)
	}
	return filepath.Dir(gitFile), true
}

func readGitLink(path string) ([]byte, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !fi.Mode().IsRegular() || fi.Size() > 64<<10 {
		return nil, errors.Errorf("%q is not a git link", path)
	}
	return os.ReadFile(path)
}

// waitForDiscards blocks until every scheduled background removal has finished.
// Test-only: production callers deliberately do not wait.
func (w *Workspace) waitForDiscards() {
	w.discards.Wait()
}

func (w *Workspace) logf(format string, args ...any) {
	if w.logger == nil {
		return
	}
	w.logger.Warn(fmt.Sprintf(format, args...))
}

// worktreeRegistration reports whether git still has path registered as a
// worktree and whether it is locked. conclusive is false when git could not be
// asked at all, which routes the caller back to the git-driven path instead of
// letting a failed probe look like an answer.
func (w *Workspace) worktreeRegistration(ctx context.Context, repo, path string) (registered, locked, conclusive bool) {
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return false, false, false
	}
	rec, found := findWorktree(records, path)
	return found, found && rec.Locked, true
}

// worktreeDirty is isDirty with the same "could not ask" distinction as
// worktreeRegistration: an unreadable status is not a clean status. It takes a
// path rather than the worktree's registered location because the fast path
// asks about the directory after it has been moved aside.
func (w *Workspace) worktreeDirty(ctx context.Context, path string) (dirty, conclusive bool) {
	dirty, err := w.isDirty(ctx, path)
	if err != nil {
		return false, false
	}
	return dirty, true
}

// discardWorktree is Destroy's fast path: it applies the same checks git would
// have applied (registered, unlocked, clean), then moves the directory aside
// and prunes the registration instead of waiting for git to walk the tree.
//
// handled=false means "not my business, run the git-driven path": every
// inconclusive probe routes there so git stays the authority on refusals and
// their messages. A refusal discovered after the move restores the directory
// first, because a refused teardown must leave the worktree exactly as it was.
func (w *Workspace) discardWorktree(ctx context.Context, repo, path string) (bool, error) {
	registered, locked, conclusive := w.worktreeRegistration(ctx, repo, path)
	if registered && !locked {
		// The move breaks a submodule's links to its git directory, so these are checked first.
		err := w.checkSubmodules(ctx, path)
		if errors.Is(err, ports.ErrTransferSubmodule) {
			return true, errors.Errorf("gitworktree: refusing to remove %q: %w (%w)", path, ports.ErrWorkspaceDirty, err)
		}
		conclusive = err == nil
	}
	if !conclusive || locked {
		return false, nil
	}
	dirName := discardedDirName
	if registered {
		dirName = checkingDirName
	}
	discarded, moved := w.discard(path, dirName)
	if !moved {
		return false, nil
	}
	// Dirtiness is judged AFTER the move, deliberately. Checking first and
	// deleting afterwards leaves a window: teardown stops the agent and gates
	// the session's shells before it gets here, but a stray watcher or
	// background child can still land a file in the worktree between the two,
	// and the delete would then take work the check said was not there. Once
	// the directory has been renamed, the worktree path no longer resolves for
	// anyone, so what git reports here is exactly what gets unlinked. The
	// worktree stays registered until the prune below, which is what keeps
	// `git status` answerable at the new location.
	if registered {
		dirty, conclusive := w.worktreeDirty(ctx, discarded)
		if !conclusive {
			err := w.undiscard(discarded, path)
			return err != nil, err
		}
		if dirty {
			refusal := errors.Errorf("gitworktree: refusing to remove %q: %w (worktree has uncommitted changes)", path, ports.ErrWorkspaceDirty)
			return true, errors.Join(refusal, w.undiscard(discarded, path))
		}
		clean, moved := w.discard(discarded, discardedDirName)
		if !moved {
			err := w.undiscard(discarded, path)
			return err != nil, err
		}
		removeWalledTrash(discarded)
		discarded = clean
	}
	if _, err := w.run(ctx, w.binary, worktreePruneArgs(repo)...); err != nil {
		// The git-driven path re-runs prune and reports the failure.
		err := w.undiscard(discarded, path)
		return err != nil, err
	}
	// Past this point the registration is gone, so restoring the directory is
	// no longer a safe undo: it would put a de-registered worktree back on disk,
	// and the next teardown would treat it as an unregistered stray and delete
	// it without a dirty check. Nothing is at risk in letting it go instead,
	// because the move only happened after a conclusive clean status: every
	// change in there is already committed on the session branch.
	stillRegistered, _, conclusive := w.worktreeRegistration(ctx, repo, path)
	if !conclusive {
		w.removeInBackground(discarded)
		return true, nil
	}
	if stillRegistered {
		refusal := errors.Errorf("gitworktree: refusing to remove %q: path is still registered after git worktree prune", path)
		return true, errors.Join(refusal, w.undiscard(discarded, path))
	}
	w.removeInBackground(discarded)
	return true, nil
}
