package gitworktree

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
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

// Revoke automatic cleanup before exposing a failed restoration for manual
// recovery. Moving the journal to pending is a fallback if its marker cannot
// be renamed; startup never sweeps that location.
func (w *Workspace) revokeRemoval(path string) (string, error) {
	if filepath.Base(path) != discardPayloadName || filepath.Dir(filepath.Dir(path)) != w.validatedDiscardRoot() {
		return path, nil
	}
	entry := filepath.Dir(path)
	err := os.Rename(filepath.Join(entry, discardRecordName), filepath.Join(entry, discardRecoveryName))
	if err == nil || errors.Is(err, os.ErrNotExist) {
		return path, nil
	}
	if pending, moved := w.moveAside(entry, w.pendingDiscardRoot()); moved {
		return filepath.Join(pending, discardPayloadName), nil
	}
	return path, errors.Errorf("gitworktree: cannot revoke queued removal before restoration %q: %w", entry, err)
}

// undiscard moves a discarded directory back to its original path. It is the
// rollback for a teardown that turned out to be refusable after the move. The
// directory must survive a refusal, exactly as it did when git itself declined
// to remove it.
func (w *Workspace) undiscard(discarded, path string) error {
	var err error
	discarded, err = w.revokeRemoval(discarded)
	if err != nil {
		w.logf("%v", err)
		return err
	}
	if err := os.Rename(discarded, path); err != nil {
		restoreErr := errors.Errorf("gitworktree: restore discarded worktree %q to %q: %w; recovery path is %q", discarded, path, err, discarded)
		w.logf("%v", restoreErr)
		return restoreErr
	}
	if filepath.Base(discarded) == discardPayloadName && (filepath.Dir(filepath.Dir(discarded)) == w.validatedDiscardRoot() || filepath.Dir(filepath.Dir(discarded)) == w.pendingDiscardRoot()) {
		w.cleanRemovalRecord(filepath.Dir(discarded))
	}
	return nil
}

type discardRecord struct {
	Version      int    `json:"version"`
	OriginalPath string `json:"originalPath"`
	RepoPath     string `json:"repoPath"`
}

const discardRecordName = "record.json"
const discardRecoveryName = "recovery.json"
const discardPayloadName = "worktree"

// recordValidatedRemoval establishes retry ownership before registration is
// pruned. The journal lives outside the payload, so repository files cannot
// impersonate validation state.
func (w *Workspace) recordValidatedRemoval(path, original, repo string) (string, error) {
	if _, err := w.validateManagedPath(original); err != nil {
		return "", err
	}
	if err := os.MkdirAll(w.validatedDiscardRoot(), 0o750); err != nil {
		return "", errors.Errorf("gitworktree: create removal journal: %w", err)
	}
	entry, err := os.MkdirTemp(w.validatedDiscardRoot(), "removal-")
	if err != nil {
		return "", errors.Errorf("gitworktree: reserve removal journal: %w", err)
	}
	record, err := json.Marshal(discardRecord{Version: 1, OriginalPath: original, RepoPath: repo})
	if err == nil {
		err = os.WriteFile(filepath.Join(entry, discardRecordName), record, 0o600)
	}
	if err != nil {
		w.cleanRemovalRecord(entry)
		return "", errors.Errorf("gitworktree: record removal ownership: %w", err)
	}
	payload := filepath.Join(entry, discardPayloadName)
	if err := os.Rename(path, payload); err != nil {
		w.cleanRemovalRecord(entry)
		return "", errors.Errorf("gitworktree: retain validated worktree: %w", err)
	}
	return payload, nil
}

func (w *Workspace) cleanRemovalRecord(entry string) {
	for _, name := range []string{discardRecordName, discardRecoveryName} {
		if err := os.Remove(filepath.Join(entry, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			w.logf("gitworktree: remove empty removal record %q: %v", entry, err)
		}
	}
	if err := os.Remove(entry); err != nil && !errors.Is(err, os.ErrNotExist) {
		w.logf("gitworktree: preserve nonempty removal journal %q: %v", entry, err)
	}
}

// removeInBackground promotes a recorded removal to trash. A blocked trash
// directory leaves the journal and its payload for startup to retry.
func (w *Workspace) removeInBackground(path string) error {
	if filepath.Base(path) == discardPayloadName && filepath.Dir(filepath.Dir(path)) == w.validatedDiscardRoot() {
		entry := filepath.Dir(path)
		approved, moved := w.moveAside(entry, w.discardedRoot())
		if !moved {
			w.logf("gitworktree: trash promotion deferred; removal journal will retry at startup from %q", entry)
			return nil
		}
		path = approved
	} else if filepath.Dir(path) != w.discardedRoot() {
		return errors.Errorf("gitworktree: removal has no validation journal: %q", path)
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

func (w *Workspace) retryValidatedRemoval(entry string) error {
	payload := filepath.Join(entry, discardPayloadName)
	info, err := os.Lstat(payload)
	if errors.Is(err, os.ErrNotExist) {
		w.cleanRemovalRecord(entry)
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.Errorf("gitworktree: invalid removal payload %q", payload)
	}
	if _, err := os.Lstat(filepath.Join(entry, discardRecoveryName)); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return err
		}
		return errors.Errorf("gitworktree: failed restoration requires manual recovery from %q", payload)
	}
	file, err := os.Open(filepath.Join(entry, discardRecordName))
	if err != nil {
		return err
	}
	var record discardRecord
	decodeErr := json.NewDecoder(io.LimitReader(file, 64*1024)).Decode(&record)
	closeErr := file.Close()
	if err := errors.Join(decodeErr, closeErr); err != nil {
		return err
	}
	if record.Version != 1 || !filepath.IsAbs(record.RepoPath) {
		return errors.Errorf("gitworktree: invalid removal record %q", entry)
	}
	if _, err := w.validateManagedPath(record.OriginalPath); err != nil {
		return err
	}
	repo, err := physicalAbs(record.RepoPath)
	if err != nil {
		return err
	}
	unlock, err := repoTeardownLock(repo)
	if err != nil {
		return err
	}
	defer unlock()
	if err := w.requireReachableRepo(repo); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	records, err := w.listRecords(ctx, repo)
	if err != nil {
		return err
	}
	if _, registered := findWorktree(records, record.OriginalPath); registered {
		if _, err := os.Lstat(record.OriginalPath); !errors.Is(err, os.ErrNotExist) {
			return errors.Errorf("gitworktree: original workspace %q is occupied or unreadable; preserving recovery path %q", record.OriginalPath, payload)
		}
		if err := w.pruneAbsentWorkspace(ctx, repo, record.OriginalPath); err != nil {
			return err
		}
	}
	return w.removeInBackground(payload)
}

// Startup retries recorded removals and trash, never unvalidated staging.
func (w *Workspace) sweepDiscarded() {
	for _, root := range []string{w.discardedRoot(), w.validatedDiscardRoot()} {
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			path := filepath.Join(root, entry.Name())
			if root == w.validatedDiscardRoot() {
				if !entry.IsDir() {
					continue
				}
				err = w.retryValidatedRemoval(path)
			} else {
				err = w.removeInBackground(path)
			}
			if err != nil {
				w.logf("gitworktree: retry removal %q: %v", path, err)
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
	if conclusive && locked && len(skipped) > 0 {
		return true, errors.Errorf("gitworktree: refusing to remove %q: %w", path, ports.ErrWorkspaceLocked)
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
		dirty, statusErr := w.isDirty(ctx, discarded)
		if statusErr != nil {
			if restoreErr := w.undiscard(discarded, path); restoreErr != nil {
				return true, errors.Join(statusErr, restoreErr)
			}
			if len(skipped) > 0 {
				return true, statusErr
			}
			return false, nil
		}
		if dirty {
			return true, errors.Join(errors.Errorf("gitworktree: refusing to remove %q: %w (worktree has uncommitted changes)", path, ports.ErrWorkspaceDirty), w.undiscard(discarded, path))
		}
	}
	validated, err := w.recordValidatedRemoval(discarded, path, repo)
	if err != nil {
		return true, errors.Join(err, w.undiscard(discarded, path))
	}
	discarded = validated
	if _, err := w.run(ctx, w.binary, worktreePruneArgs(repo)...); err != nil {
		if restoreErr := w.undiscard(discarded, path); restoreErr != nil {
			return true, errors.Join(err, restoreErr)
		}
		if len(skipped) > 0 {
			return true, err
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
