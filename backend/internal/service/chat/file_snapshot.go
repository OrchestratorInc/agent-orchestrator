package chat

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/filesnapshot"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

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

// SetTurnArtifactSnapshot wires the artifact snapshot taken as each turn starts
// while session forks are on. Nil turns it off.
func SetTurnArtifactSnapshot(snapshot func(context.Context, domain.SessionID, []string)) {
	if snapshot == nil {
		turnArtifactSnapshot.Store(nil)
		return
	}
	turnArtifactSnapshot.Store(&snapshot)
}

// fileSnapshotBudget bounds the snapshot taken before each turn. The turn waits
// for it, so a repository too large to snapshot in time costs that turn its file
// restore rather than holding the agent. A var only so tests can shorten it.
var fileSnapshotBudget = 10 * time.Second

// fileSnapshotCooldown is how long a controller stops taking turn snapshots after
// one ran out of its budget. A snapshot that times out means git can't keep up
// (a huge worktree, or a host so loaded that git is being killed), and every send
// in that state would otherwise wait the full budget before it reaches the agent
// for a snapshot that also fails (#9795: one send waited 44 s). The turns sent
// meanwhile can't restore files on rollback, as a timed-out snapshot couldn't.
const fileSnapshotCooldown = 2 * time.Minute

// captureFileSnapshot is filesnapshot.Capture, a var so tests can make it slow.
var captureFileSnapshot = filesnapshot.Capture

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

func (c *Controller) startSnapshotFiles(ctx context.Context, turnIDs []string) {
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
	done := make(chan struct{})
	snapCtx, snapCancel := context.WithCancel(context.WithoutCancel(ctx))
	c.mu.Lock()
	c.snapshotDone = done
	c.snapshotCancel = snapCancel
	c.mu.Unlock()
	go func() {
		defer func() {
			snapCancel()
			c.mu.Lock()
			if c.snapshotDone == done {
				c.snapshotDone = nil
				c.snapshotCancel = nil
			}
			c.mu.Unlock()
			close(done)
		}()
		c.snapshotFiles(snapCtx, turnIDs)
	}()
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
func (c *Controller) snapshotFiles(ctx context.Context, turnIDs []string) {
	rollsBack := ports.SupportsRollback(c.conv)
	forForks := forkSnapshots.Load() && forksOlderTurns(c.harness) && c.reviewID == ""
	if c.fileSnapshotsPaused() {
		// The artifacts snapshot is skipped with the files one: it only serves
		// the same forks, and the turn would still wait for it.
		return
	}
	// The session's artifacts are kept alongside the files, not after them, so
	// the turn waits for the slower of the two rather than both.
	var artifacts sync.WaitGroup
	if snapshot := turnArtifactSnapshot.Load(); snapshot != nil && forForks {
		artifacts.Add(1)
		go func(ctx context.Context, id domain.SessionID, turnIDs []string) {
			defer artifacts.Done()
			(*snapshot)(ctx, id, turnIDs)
		}(ctx, c.sessionID, turnIDs)
	}
	defer artifacts.Wait()
	if (!rollsBack && !forForks) || c.workspacePath == "" || c.reviewID != "" {
		return
	}
	refs := make([]string, len(turnIDs))
	for i, turnID := range turnIDs {
		refs[i] = filesnapshot.Ref(c.sessionID, turnID)
	}
	captureCtx, cancel := context.WithTimeout(ctx, fileSnapshotBudget)
	defer cancel()
	if err := captureFileSnapshot(captureCtx, c.workspacePath, refs...); err != nil {
		level := slog.LevelWarn
		switch {
		case errors.Is(err, filesnapshot.ErrNotRepository):
			level = slog.LevelDebug
		case errors.Is(err, filesnapshot.ErrTooLarge):
			level = slog.LevelInfo
		}
		c.log.Log(ctx, level, "chat file snapshot failed; rolling this turn back will not restore files",
			"session", c.sessionID, "turn", turnIDs[0], "error", err)
		// Ran out of its own budget, not cancelled by the caller: git can't keep up.
		if errors.Is(captureCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
			c.pauseFileSnapshots()
			c.log.Warn("chat file snapshots paused: the last one ran out of time, so turns are sent without one for a while",
				"session", c.sessionID, "budget", fileSnapshotBudget, "pause", fileSnapshotCooldown)
		}
	}
}

// fileSnapshotsPaused reports whether a recent snapshot ran out of time and the
// cooldown it started is still running.
func (c *Controller) fileSnapshotsPaused() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.fileSnapshotsPausedUntil.IsZero() && c.now().Before(c.fileSnapshotsPausedUntil)
}

func (c *Controller) pauseFileSnapshots() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.fileSnapshotsPausedUntil = c.now().Add(fileSnapshotCooldown)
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

// slowDispatchThreshold is how long a send may take, from the moment Service.Send
// took it to the end of its dispatch, before it is logged with the time each step
// took. The user waits for all of it, so the log says which step held a slow send:
// taking the request in, AO's own bookkeeping, the snapshots, or the agent
// accepting the prompt (#9795).
const slowDispatchThreshold = 5 * time.Second

type sendReceivedKey struct{}

// withSendReceived marks when a send entered the service, so the dispatch it
// leads to can count the session checks, the wait for the send lock and the
// recording of the message. An outer mark wins.
func withSendReceived(ctx context.Context, at time.Time) context.Context {
	if _, ok := ctx.Value(sendReceivedKey{}).(time.Time); ok {
		return ctx
	}
	return context.WithValue(ctx, sendReceivedKey{}, at)
}

// sendReceivedAt is when the send behind ctx entered the service, or fallback for
// a dispatch no send is waiting on (a queued message draining after a turn).
func sendReceivedAt(ctx context.Context, fallback time.Time) time.Time {
	if at, ok := ctx.Value(sendReceivedKey{}).(time.Time); ok && at.Before(fallback) {
		return at
	}
	return fallback
}

// logSlowDispatch reports a send that took longer than slowDispatchThreshold,
// from when the service took it to the dispatch's exit. Wall-clock times on
// purpose: c.now is the injectable clock.
func (c *Controller) logSlowDispatch(turnID string, received, started, prepared, snapshotted, sent, ended time.Time, deferredSnapshotWait time.Duration, sendErr error) {
	attrs := slowDispatchAttrs(received, started, prepared, snapshotted, sent, ended, sendErr)
	if attrs == nil {
		return
	}
	if deferredSnapshotWait > 0 {
		attrs = append(attrs, "deferred_snapshot_wait_ms", deferredSnapshotWait.Milliseconds())
	}
	c.log.Warn("chat dispatch slow: the turn took long to reach the agent",
		append([]any{"session", c.sessionID, "turn", turnID}, attrs...)...)
}

// slowDispatchAttrs is what a slow dispatch logs, or nil for one under
// slowDispatchThreshold. received is when the service took the send and started
// when its dispatch began: accept_ms is the time between (session checks, the
// wait for the send lock, recording the message). prepared, snapshotted and sent
// mark the end of AO's bookkeeping, its pre-send snapshot work, and SendTurn; a stage the dispatch never reached is zero and its duration is left out.
func slowDispatchAttrs(received, started, prepared, snapshotted, sent, ended time.Time, sendErr error) []any {
	total := ended.Sub(received)
	if total < slowDispatchThreshold {
		return nil
	}
	attrs := []any{"total_ms", total.Milliseconds(), "accept_ms", started.Sub(received).Milliseconds()}
	if !prepared.IsZero() {
		attrs = append(attrs, "prepare_ms", prepared.Sub(started).Milliseconds())
	}
	if !snapshotted.IsZero() {
		attrs = append(attrs, "snapshot_ms", snapshotted.Sub(prepared).Milliseconds())
	}
	if !sent.IsZero() {
		attrs = append(attrs, "provider_send_ms", sent.Sub(snapshotted).Milliseconds(),
			"after_send_ms", ended.Sub(sent).Milliseconds(), "send_failed", sendErr != nil)
	} else {
		attrs = append(attrs, "reached_provider", false)
	}
	return attrs
}
