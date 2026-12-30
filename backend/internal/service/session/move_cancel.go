package session

import (
	"context"
	"os"
	"slices"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionmove"
)

// This daemon decides whether a Cloud move is cancelled or final. A move to AO
// Cloud is final once CompleteMove marks the session moved, one from it once
// its agent is about to start here (startMovedSession). A cancel before that is
// recorded, so a request of the move that arrives later is refused.
var (
	errMoveCancelled = apierr.Conflict("MOVE_CANCELLED", "The move was cancelled.", nil)
	errMoveTooLate   = apierr.Conflict("MOVE_TOO_LATE", "The session already continues in its new place, so the move can no longer be cancelled.", nil)
	// The next try can find the agent gone, so this is no final refusal.
	errMoveAgentRunning = apierr.Unavailable("MOVE_AGENT_RUNNING", "The agent this move started on this computer could not be stopped yet, so the move is not cancelled. Try again in a moment.")
)

type moveCancelStore interface {
	CancelMove(ctx context.Context, moveID string, at time.Time) error
	CancelSessionMove(ctx context.Context, id domain.SessionID, moveID string, at time.Time) (bool, error)
	MoveCancelled(ctx context.Context, moveID string) (bool, error)
}

// moveWork is a request of a move that runs now.
type moveWork struct {
	moveID string
	cancel context.CancelCauseFunc
	ended  chan struct{}
}

// placedBranch is a branch a move placed at tip in a repository here, and the commit it was at before.
type placedBranch struct{ repo, branch, tip, was string }

const (
	// moveStopLimit bounds the wait for a cancelled request, which can change
	// nothing more by then and only take long to clean up.
	moveStopLimit = 15 * time.Second
	moveUndoLimit = time.Minute
)

// cancellable runs a request of a move so that a cancel ends it.
func cancellable[T any](ctx context.Context, s *Service, moveID string, run func(context.Context) (T, error)) (T, error) {
	var none T
	work := &moveWork{moveID: moveID, ended: make(chan struct{})}
	ctx, work.cancel = context.WithCancelCause(ctx)
	defer work.cancel(nil)
	s.cloudMoves.mu.Lock()
	cancelled, err := s.moveCancelled(ctx, moveID)
	if err == nil && !cancelled {
		s.cloudMoves.work = append(s.cloudMoves.work, work)
	}
	s.cloudMoves.mu.Unlock()
	if err != nil {
		return none, err
	}
	if cancelled {
		return none, errMoveCancelled
	}
	defer func() {
		s.cloudMoves.mu.Lock()
		defer s.cloudMoves.mu.Unlock()
		s.cloudMoves.work = slices.DeleteFunc(s.cloudMoves.work, func(w *moveWork) bool { return w == work })
		close(work.ended)
	}()
	out, err := run(ctx)
	if err != nil && errors.Is(context.Cause(ctx), errMoveCancelled) {
		return none, errMoveCancelled
	}
	return out, err
}

func (s *Service) moveCancelled(ctx context.Context, moveID string) (bool, error) {
	store, ok := s.store.(moveCancelStore)
	if !ok {
		return false, nil
	}
	return store.MoveCancelled(ctx, moveID)
}

// CancelMove cancels a move to AO Cloud. The session's branch, index and files
// are as they were; its agent stays stopped, for the caller to resume once the
// session in AO Cloud is gone.
func (s *Service) CancelMove(ctx context.Context, id domain.SessionID, moveID string) error {
	store, err := s.moveCancelStore(moveID)
	if err != nil {
		return err
	}
	cancelled, err := store.CancelSessionMove(ctx, id, moveID, s.clock().UTC())
	if err != nil {
		return err
	}
	if !cancelled {
		_, found, err := s.store.GetSession(ctx, id)
		if err != nil {
			return err
		}
		if !found {
			return apierr.NotFound("SESSION_NOT_FOUND", "Session not found")
		}
		return errMoveTooLate
	}
	s.stopMove(ctx, moveID)
	return nil
}

// CancelMoveHere cancels a move from AO Cloud, and removes what it made here.
func (s *Service) CancelMoveHere(ctx context.Context, moveID string) error {
	store, err := s.moveCancelStore(moveID)
	if err != nil {
		return err
	}
	if err := s.stopUnrecordedAgent(ctx, moveID); err != nil {
		return err
	}
	leftover, err := s.recordMoveHereCancelled(ctx, store, moveID)
	if err != nil {
		return err
	}
	s.stopMove(ctx, moveID)
	if leftover != "" {
		// This daemon stopped during the import.
		if _, err := s.RollbackSpawn(ctx, leftover); err != nil {
			s.moveLog().WarnContext(ctx, "move: remove the cancelled import's session", "session", leftover, "err", err)
		}
		s.undoMoveHere(ctx, moveID, nil)
	}
	if dir := moveArtifactsDir(s.dataDir, moveID); dir != "" {
		if err := os.RemoveAll(dir); err != nil {
			s.moveLog().WarnContext(ctx, "move: remove the downloaded artifacts folder", "move", moveID, "err", err)
		}
	}
	return nil
}

func (s *Service) moveCancelStore(moveID string) (moveCancelStore, error) {
	if moveID == "" {
		return nil, apierr.Invalid("MOVE_ID_REQUIRED", "moveId is required", nil)
	}
	store, ok := s.store.(moveCancelStore)
	if !ok {
		return nil, apierr.NotImplemented("MOVE_UNSUPPORTED", "This build cannot cancel session moves")
	}
	return store, nil
}

// stopUnrecordedAgent makes sure that an import this daemon stopped during left
// no agent running. A daemon that stops as the agent starts has not recorded
// it with the session yet, and nothing else could start one for that session.
func (s *Service) stopUnrecordedAgent(ctx context.Context, moveID string) error {
	s.cloudMoves.mu.Lock()
	working := s.cloudMoves.working(moveID)
	s.cloudMoves.mu.Unlock()
	if working {
		return nil
	}
	rec, found, err := s.store.GetSessionByClientRequestID(ctx, moveID)
	if err != nil || !found || agentRecorded(rec) {
		return err
	}
	if err := s.manager.StopUnrecordedAgent(ctx, rec.ID); err != nil {
		s.moveLog().WarnContext(ctx, "move: stop the agent of an interrupted import", "move", moveID, "session", rec.ID, "err", err)
		return errMoveAgentRunning
	}
	return nil
}

func agentRecorded(rec domain.SessionRecord) bool {
	return rec.ClientRequestCommitted || rec.Metadata.RuntimeHandleID != "" || rec.Metadata.ProviderConversationID != ""
}

// working reports whether a request of the move runs now; mu is held.
func (c *cloudMoves) working(moveID string) bool {
	return slices.ContainsFunc(c.work, func(w *moveWork) bool { return w.moveID == moveID })
}

func (s *Service) recordMoveHereCancelled(ctx context.Context, store moveCancelStore, moveID string) (leftover domain.SessionID, err error) {
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	if s.cloudMoves.starting[moveID] {
		return "", errMoveTooLate
	}
	rec, found, err := s.store.GetSessionByClientRequestID(ctx, moveID)
	if err != nil {
		return "", err
	}
	if found && agentRecorded(rec) {
		return "", errMoveTooLate
	}
	if err := store.CancelMove(ctx, moveID, s.clock().UTC()); err != nil {
		return "", err
	}
	if found && !rec.IsTerminated && !s.cloudMoves.working(moveID) {
		leftover = rec.ID
	}
	return leftover, nil
}

// startMovedSession makes a move here final; it fails when a cancel came first.
func (s *Service) startMovedSession(ctx context.Context, moveID string) error {
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	cancelled, err := s.moveCancelled(ctx, moveID)
	if err != nil {
		return err
	}
	if cancelled {
		return errMoveCancelled
	}
	if s.cloudMoves.starting == nil {
		s.cloudMoves.starting = map[string]bool{}
	}
	s.cloudMoves.starting[moveID] = true
	return nil
}

func (s *Service) movedSessionStarted(moveID string) {
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	delete(s.cloudMoves.starting, moveID)
}

// stopMove ends what a cancelled move has running here, and waits for it.
func (s *Service) stopMove(ctx context.Context, moveID string) {
	var ending []<-chan struct{}
	s.cloudMoves.mu.Lock()
	for _, work := range s.cloudMoves.work {
		if work.moveID == moveID {
			work.cancel(errMoveCancelled)
			ending = append(ending, work.ended)
		}
	}
	for _, clone := range s.cloudMoves.clones {
		if clone.leave(moveID, s.clock()) {
			clone.cancelled = true
			clone.cancel(errMoveCancelled)
			ending = append(ending, clone.ended)
		}
	}
	s.cloudMoves.mu.Unlock()
	limit := time.NewTimer(moveStopLimit)
	defer limit.Stop()
	for _, ended := range ending {
		select {
		case <-ended:
		case <-limit.C:
			s.moveLog().WarnContext(ctx, "move: a cancelled step is still ending", "move", moveID)
			return
		case <-ctx.Done():
			return
		}
	}
}

// undoMoveHere puts the branches of an import that failed back. A worktree its
// spawn kept, as Setup left files in it, stays but no longer holds the branch.
func (s *Service) undoMoveHere(ctx context.Context, moveID string, placed []placedBranch) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), moveUndoLimit)
	defer cancel()
	if rec, found, err := s.store.GetSessionByClientRequestID(ctx, moveID); err == nil && found && rec.IsTerminated && !rec.ClientRequestCommitted {
		s.eachMovedWorktree(ctx, rec, sessionmove.ReleaseBranch)
	}
	for _, branch := range placed {
		if err := sessionmove.UnplaceBranch(ctx, branch.repo, branch.branch, branch.tip, branch.was); err != nil {
			s.moveLog().WarnContext(ctx, "move: put a branch back", "move", moveID, "err", err)
		}
	}
}
