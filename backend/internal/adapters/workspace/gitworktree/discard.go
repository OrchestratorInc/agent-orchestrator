package gitworktree

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"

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

// Unvalidated moves and failed restorations are never swept at startup.
func (w *Workspace) pendingDiscardRoot() string {
	return filepath.Join(w.managedRoot, ".pending-discard")
}

// validatedDiscardRoot durably owns validated removals when trash promotion
// is unavailable. Startup retries these entries, never unvalidated staging.
func (w *Workspace) validatedDiscardRoot() string {
	return filepath.Join(w.managedRoot, ".validated-discard")
}

// discardedRoot is where discarded worktrees wait to be unlinked. It lives
// inside the managed root so the rename never crosses a filesystem boundary
// (which would silently turn the O(1) move back into a full copy), and is
// dot-prefixed so it cannot collide with a project id.
func (w *Workspace) discardedRoot() string {
	return filepath.Join(w.managedRoot, discardedDirName)
}

// discard stages path outside the live workspace. Only removeInBackground
// commits a validated teardown to the restart-swept discard root. False means
// the path is gone, the rename failed, or staging could not be created. The
// caller decides whether its safety contract permits a Git-driven fallback.
func (w *Workspace) discard(path string) (string, bool) {
	return w.moveAside(path, w.pendingDiscardRoot())
}

func (w *Workspace) moveAside(path, root string) (string, bool) {
	if err := os.MkdirAll(root, 0o750); err != nil {
		return "", false
	}
	base := filepath.Base(path)
	for i := range 100 {
		candidate := filepath.Join(root, fmt.Sprintf("%s-%d-%d", base, time.Now().UnixNano(), i))
		if _, err := os.Lstat(candidate); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", false
		}
		if err := os.Rename(path, candidate); err != nil {
			return "", false
		}
		return candidate, true
	}
	return "", false
}

// undiscard moves a discarded directory back to its original path. It is the
// rollback for a teardown that turned out to be refusable after the move. The
// directory must survive a refusal, exactly as it did when git itself declined
// to remove it.
func (w *Workspace) undiscard(discarded, path string) error {
	if err := os.Rename(discarded, path); err != nil {
		restoreErr := errors.Errorf("gitworktree: restore discarded worktree %q to %q: %w; recovery path is %q", discarded, path, err, discarded)
		w.logf("%v", restoreErr)
		return restoreErr
	}
	return nil
}

// removeInBackground durably records validation before background removal.
// A blocked trash directory leaves a validated entry for startup to retry.
// Failure to record validation is returned; its recovery path stays unswept.
func (w *Workspace) removeInBackground(path string) error {
	if filepath.Dir(path) == w.pendingDiscardRoot() {
		validated, moved := w.moveAside(path, w.validatedDiscardRoot())
		if !moved {
			err := errors.Errorf("gitworktree: could not record validated removal; recovery path is %q", path)
			w.logf("%v", err)
			return err
		}
		path = validated
	}
	if filepath.Dir(path) == w.validatedDiscardRoot() {
		approved, moved := w.moveAside(path, w.discardedRoot())
		if !moved {
			w.logf("gitworktree: trash promotion deferred; validated removal will retry at startup from %q", path)
			return nil
		}
		path = approved
	}
	w.discards.Add(1)
	go func() {
		defer w.discards.Done()
		if err := removeAllWithRetry(context.Background(), path); err != nil {
			w.logf("gitworktree: could not remove discarded worktree %q: %v", path, err)
		}
	}()
	return nil
}

// sweepDiscarded retries only durably validated removals and trash. Staging
// and refused restorations under pendingDiscardRoot remain recovery data.
func (w *Workspace) sweepDiscarded() {
	for _, root := range []string{w.discardedRoot(), w.validatedDiscardRoot()} {
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if err := w.removeInBackground(filepath.Join(root, entry.Name())); err != nil {
				w.logf("gitworktree: retry discarded removal: %v", err)
			}
		}
	}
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
// ForceDestroy permits captured edits but still validates skipped paths.
//
// handled=false means "not my business, run the git-driven path": every
// inconclusive probe routes there so git stays the authority on refusals and
// their messages. A refusal discovered after the move restores the directory
// first, because a refused teardown must leave the worktree exactly as it was.
func (w *Workspace) discardWorktree(ctx context.Context, repo, path string, skipped map[string]string, force bool) (bool, error) {
	registered, locked, conclusive := w.worktreeRegistration(ctx, repo, path)
	if conclusive && locked && len(skipped) > 0 && w.liftStaleAddLock(ctx, repo, path) {
		registered, locked, conclusive = w.worktreeRegistration(ctx, repo, path)
	}
	if !conclusive || locked {
		return false, nil
	}
	discarded, moved := w.discard(path)
	if !moved {
		return false, nil
	}
	movedSkipped := make(map[string]string, len(skipped))
	for name, original := range skipped {
		rel, err := filepath.Rel(path, original)
		if err != nil || !filepath.IsLocal(rel) || rel == "." {
			return true, errors.Join(errors.Errorf("gitworktree: invalid skipped child path for %q: %q", name, original), w.undiscard(discarded, path))
		}
		movedSkipped[name] = filepath.Join(discarded, rel)
	}
	if err := requireEmptySkippedChildPaths(discarded, movedSkipped); err != nil {
		return true, errors.Join(err, w.undiscard(discarded, path))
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
	if registered && !force {
		dirty, conclusive := w.worktreeDirty(ctx, discarded)
		if !conclusive {
			if err := w.undiscard(discarded, path); err != nil {
				return true, err
			}
			return false, nil
		}
		if dirty {
			return true, errors.Join(errors.Errorf("gitworktree: refusing to remove %q: %w (worktree has uncommitted changes)", path, ports.ErrWorkspaceDirty), w.undiscard(discarded, path))
		}
	}
	if _, err := w.run(ctx, w.binary, worktreePruneArgs(repo)...); err != nil {
		if restoreErr := w.undiscard(discarded, path); restoreErr != nil {
			return true, errors.Join(err, restoreErr)
		}
		return false, nil //nolint:nilerr // the git-driven path re-runs prune and reports the failure
	}
	// Past this point the registration is gone, so restoring the directory is
	// no longer a safe undo: it would put a de-registered worktree back on disk,
	// and the next teardown would treat it as an unregistered stray and delete
	// it without a dirty check. Nothing is at risk in letting it go instead,
	// because the move only happened after a conclusive clean status or a
	// force teardown of edits already captured by StashUncommitted.
	stillRegistered, _, conclusive := w.worktreeRegistration(ctx, repo, path)
	if !conclusive {
		return true, w.removeInBackground(discarded)
	}
	if stillRegistered {
		return true, errors.Join(errors.Errorf("gitworktree: refusing to remove %q: path is still registered after git worktree prune", path), w.undiscard(discarded, path))
	}
	return true, w.removeInBackground(discarded)
}
