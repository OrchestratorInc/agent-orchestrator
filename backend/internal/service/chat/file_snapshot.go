package chat

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionartifacts"
)

var writeSnapshotRefs = filesnapshot.WriteRefs

// forkSnapshots also makes the turns of agents whose forks can start from an
// older turn save a snapshot, not just turns of agents that can roll back: such
// a fork starts from it. It is on while session forks are enabled.
var forkSnapshots atomic.Bool

// EnableForkSnapshots turns on a snapshot before every turn, for session forks.
func EnableForkSnapshots(enabled bool) { forkSnapshots.Store(enabled) }

// turnArtifactSnapshot keeps a session's artifacts as they are when turns
// start, under those turns, next to the files snapshot, so a fork of an older
// turn can copy them.
var turnArtifactSnapshot atomic.Pointer[func(context.Context, domain.SessionID, []string)]
var fastEmptyTurnArtifacts atomic.Bool

// SetTurnArtifactSnapshot wires the artifact snapshot taken as each turn starts
// while session forks are on. Nil turns it off.
func SetTurnArtifactSnapshot(snapshot func(context.Context, domain.SessionID, []string)) {
	fastEmptyTurnArtifacts.Store(false)
	if snapshot == nil {
		turnArtifactSnapshot.Store(nil)
		return
	}
	turnArtifactSnapshot.Store(&snapshot)
}

// EnableEmptyTurnArtifactFastPath allows empty Turn-1 artifact manifests to be written asynchronously.
func EnableEmptyTurnArtifactFastPath(enabled bool) {
	fastEmptyTurnArtifacts.Store(enabled)
}

// fileSnapshotBudget bounds the snapshot taken before each turn. The turn waits
// for it, so a repository too large to snapshot in time costs that turn its file
// restore rather than holding the agent.
const fileSnapshotBudget = 10 * time.Second

// RollbackPreview says what rolling back to a turn would do to the worktree.
type RollbackPreview struct {
	// Unavailable says why the files cannot be restored; empty when they can. A
	// rollback then changes only the conversation.
	Unavailable string
	Changes     []filesnapshot.Change
	// CommitsSince counts commits made on the branch after the turn. A restore
	// leaves them in place, so their changes come back as uncommitted edits.
	CommitsSince int
	// PlanID is what a rollback that restores these files must be given. It stops
	// matching as soon as the worktree changes, so nothing the preview did not
	// list is ever overwritten.
	PlanID string
}

// RollbackPreview reports what restoring the files from before turnID would
// change, without changing anything or waking the session's agent.
func (s *Service) RollbackPreview(ctx context.Context, id domain.SessionID, turnID string) (RollbackPreview, error) {
	record, found, err := s.sessions.GetSession(ctx, id)
	if err != nil {
		return RollbackPreview{}, err
	}
	if !found {
		return RollbackPreview{}, ports.ErrSessionNotFound
	}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if err != nil {
		return RollbackPreview{}, err
	}
	turn, err := s.store.TurnByID(ctx, turnID)
	if err != nil {
		return RollbackPreview{}, err
	}
	if turn.ConversationID != conversation.ID {
		return RollbackPreview{}, errors.Errorf("%w: turn %s is not in this session's conversation",
			domain.ErrNoConversationTurn, turnID)
	}
	s.mu.Lock()
	ctrl := s.controllers[id]
	s.mu.Unlock()
	if ctrl != nil {
		ctrl.waitSnapshot(ctx)
	}
	restore, unavailable, err := planFileRestore(ctx, record.Metadata.WorkspacePath, id, turnID)
	if err != nil {
		return RollbackPreview{}, err
	}
	return RollbackPreview{Unavailable: unavailable, Changes: restore.Changes, CommitsSince: restore.CommitsSince, PlanID: restore.PlanID}, nil
}

// restoreFiles puts the worktree back to the snapshot taken before turnID, once
// the files are known to still match the preview whose PlanID the user
// confirmed. What it overwrites is saved under a ref first, so it outlives the
// rollback, and a failed write is undone before this returns.
func (c *Controller) restoreFiles(ctx context.Context, turnID, planID string) (filesnapshot.Restore, error) {
	c.waitSnapshot(ctx)
	restore, unavailable, err := planFileRestore(ctx, c.workspacePath, c.sessionID, turnID)
	if err != nil {
		return filesnapshot.Restore{}, err
	}
	if unavailable != "" {
		return filesnapshot.Restore{}, errors.Errorf("%w: %s", ErrFilesNotRestorable, unavailable)
	}
	if restore.PlanID != planID {
		return filesnapshot.Restore{}, ErrFilesChanged
	}
	if len(restore.Changes) == 0 {
		return restore, nil
	}
	if err := restore.Save(ctx, filesnapshot.BeforeRollbackRef(c.sessionID, turnID)); err != nil {
		return filesnapshot.Restore{}, errors.Errorf("save files before restoring %s: %w", turnID, err)
	}
	if err := restore.Apply(ctx); err != nil {
		return filesnapshot.Restore{}, c.undoFileRestore(ctx, restore, errors.Errorf("restore files for %s: %w", turnID, err))
	}
	return restore, nil
}

// planFileRestore works out how to put the worktree back to before turnID. A
// non-empty unavailable says, in words a user can act on, why it cannot be.
func planFileRestore(ctx context.Context, workspace string, session domain.SessionID, turnID string) (filesnapshot.Restore, string, error) {
	if workspace == "" {
		return filesnapshot.Restore{}, "this session has no workspace", nil
	}
	// Planning hashes the worktree like the snapshot before a turn does, so it
	// gets the same budget instead of holding the preview or the rollback.
	planCtx, cancel := context.WithTimeout(ctx, fileSnapshotBudget)
	defer cancel()
	restore, err := filesnapshot.Plan(planCtx, workspace, filesnapshot.Ref(session, turnID))
	switch {
	case err != nil && ctx.Err() == nil && errors.Is(planCtx.Err(), context.DeadlineExceeded):
		return restore, "reading the worktree's files took too long", nil
	case errors.Is(err, filesnapshot.ErrNotRepository):
		return restore, "the workspace is not a git repository", nil
	case errors.Is(err, filesnapshot.ErrNotFound):
		return restore, "AO has no snapshot of the files from before this turn", nil
	case errors.Is(err, filesnapshot.ErrNestedRepository):
		return restore, "the workspace contains another git repository, whose files AO cannot restore", nil
	case errors.Is(err, filesnapshot.ErrTooLarge):
		return restore, "the worktree has too many or too large untracked files to restore safely", nil
	case err != nil:
		return restore, "", errors.Errorf("plan file restore for %s: %w", turnID, err)
	}
	return restore, "", nil
}

func (c *Controller) startSnapshotFiles(ctx context.Context, turnIDs []string, fastEmptyArtifacts bool) {
	rollsBack := ports.SupportsRollback(c.conv)
	forForks := forkSnapshots.Load() && forksOlderTurns(c.harness) && c.reviewID == ""
	needArtifacts := turnArtifactSnapshot.Load() != nil && forForks
	needFiles := (rollsBack || forForks) && c.workspacePath != "" && c.reviewID == ""
	if !needArtifacts && !needFiles {
		return
	}
	c.waitSnapshot(ctx)
	if ctx.Err() != nil {
		return
	}
	var prepared *filesnapshot.PreparedClean
	if needFiles {
		if candidate, ok := filesnapshot.ConsumePreparedClean(c.workspacePath); ok {
			prepared = candidate
		}
	}
	useEmptyArtifactManifest := needArtifacts && fastEmptyArtifacts && fastEmptyTurnArtifacts.Load() && c.artifactDir != ""
	ready := make(chan struct{})
	done := make(chan struct{})
	snapCtx, snapCancel := context.WithCancel(context.WithoutCancel(ctx))
	c.mu.Lock()
	c.snapshotReady = ready
	c.snapshotDone = done
	c.snapshotCancel = snapCancel
	c.mu.Unlock()
	go func() {
		readyOnce := sync.OnceFunc(func() { close(ready) })
		defer func() {
			readyOnce()
			snapCancel()
			c.mu.Lock()
			if c.snapshotDone == done {
				c.snapshotReady = nil
				c.snapshotDone = nil
				c.snapshotCancel = nil
			}
			c.mu.Unlock()
			close(done)
		}()
		c.snapshotFilesWith(snapCtx, turnIDs, prepared, useEmptyArtifactManifest, readyOnce)
	}()
}

func (c *Controller) keepRunningSnapshot() {
	c.mu.Lock()
	c.snapshotCancel = nil
	c.mu.Unlock()
}

func (c *Controller) waitSnapshotReady(ctx context.Context) {
	c.mu.Lock()
	ready := c.snapshotReady
	c.mu.Unlock()
	if ready == nil {
		return
	}
	select {
	case <-ready:
	case <-ctx.Done():
	}
}

func (c *Controller) waitSnapshot(ctx context.Context) {
	c.mu.Lock()
	done := c.snapshotDone
	c.mu.Unlock()
	if done == nil {
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func (c *Controller) cancelSnapshot() {
	c.mu.Lock()
	cancel := c.snapshotCancel
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (c *Controller) cancelAndWaitSnapshot() {
	c.mu.Lock()
	cancel := c.snapshotCancel
	done := c.snapshotDone
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

// snapshotFiles records the worktree before turns reach the provider, so rolling
// one back can also put its files back, and a fork of an older turn can start
// from them. Only a session whose agent can roll back, or whose forks can start
// from an older turn, gets one; other turns never wait for it. A failure never
// holds the turn: it only means that turn's files can't be restored or forked.
func (c *Controller) snapshotFiles(ctx context.Context, turnIDs []string, fastEmptyArtifacts bool) {
	c.waitSnapshot(ctx)
	if ctx.Err() != nil {
		return
	}
	var prepared *filesnapshot.PreparedClean
	rollsBack := ports.SupportsRollback(c.conv)
	forForks := forkSnapshots.Load() && forksOlderTurns(c.harness) && c.reviewID == ""
	if (rollsBack || forForks) && c.workspacePath != "" && c.reviewID == "" {
		if candidate, ok := filesnapshot.ConsumePreparedClean(c.workspacePath); ok {
			prepared = candidate
		}
	}
	useEmptyArtifactManifest := turnArtifactSnapshot.Load() != nil && forForks && fastEmptyArtifacts && fastEmptyTurnArtifacts.Load() && c.artifactDir != ""
	c.snapshotFilesWith(ctx, turnIDs, prepared, useEmptyArtifactManifest, nil)
}

func (c *Controller) snapshotFilesWith(ctx context.Context, turnIDs []string, prepared *filesnapshot.PreparedClean, useEmptyArtifactManifest bool, onReady func()) {
	rollsBack := ports.SupportsRollback(c.conv)
	forForks := forkSnapshots.Load() && forksOlderTurns(c.harness) && c.reviewID == ""
	needArtifacts := turnArtifactSnapshot.Load() != nil && forForks
	var artifacts sync.WaitGroup
	if snapshot := turnArtifactSnapshot.Load(); snapshot != nil && forForks {
		artifacts.Add(1)
		go func(ctx context.Context, id domain.SessionID, turnIDs []string) {
			defer artifacts.Done()
			if useEmptyArtifactManifest {
				keptAt := c.now()
				for _, turnID := range turnIDs {
					if err := sessionartifacts.WriteTurnArtifacts(c.artifactDir, turnID, map[string]string{}, []string{}, keptAt); err != nil {
						c.log.Debug("session fork: keep empty artifacts at turn start", "session", id, "turn", turnID, "err", err)
					}
				}
				return
			}
			(*snapshot)(ctx, id, turnIDs)
		}(ctx, c.sessionID, turnIDs)
	}
	defer artifacts.Wait()
	if (!rollsBack && !forForks) || c.workspacePath == "" || c.reviewID != "" {
		if onReady != nil && (!needArtifacts || useEmptyArtifactManifest) {
			onReady()
		}
		return
	}
	refs := make([]string, len(turnIDs))
	for i, turnID := range turnIDs {
		refs[i] = filesnapshot.Ref(c.sessionID, turnID)
	}
	captureCtx, cancel := context.WithTimeout(ctx, fileSnapshotBudget)
	defer cancel()
	var err error
	if prepared != nil && prepared.VerifyClean(captureCtx) {
		if onReady != nil && (!needArtifacts || useEmptyArtifactManifest) {
			onReady()
		}
		err = writeSnapshotRefs(captureCtx, prepared.Top, prepared.Snapshot, refs...)
	} else {
		err = filesnapshot.Capture(captureCtx, c.workspacePath, refs...)
	}
	if err != nil {
		level := slog.LevelWarn
		switch {
		case errors.Is(err, filesnapshot.ErrNotRepository):
			level = slog.LevelDebug
		case errors.Is(err, filesnapshot.ErrTooLarge):
			level = slog.LevelInfo
		}
		c.log.Log(ctx, level, "chat file snapshot failed; rolling this turn back will not restore files",
			"session", c.sessionID, "turn", turnIDs[0], "error", err)
	}
}

// undoFileRestore puts back files a rollback restored before the step that
// failed, and returns that failure.
func (c *Controller) undoFileRestore(ctx context.Context, restore filesnapshot.Restore, cause error) error {
	if len(restore.Changes) == 0 {
		return cause
	}
	if err := restore.Undo(context.WithoutCancel(ctx)); err != nil {
		c.log.Error("chat rollback: files were restored but could not be put back after a failure",
			"session", c.sessionID, "error", err, "cause", cause)
		return errors.Join(cause, errors.Errorf("put restored files back: %w", err))
	}
	return cause
}
