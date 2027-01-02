package session

import (
	"context"
	"os"
	"slices"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionmove"
)

// This daemon decides whether a Cloud move is cancelled or final. A move to AO
// Cloud is final once CompleteMove marks the session moved, one from it once
// its agent is about to start here (startMovedSession). A cancel before that is
// recorded, so a request of the move that arrives later is refused.
var (
	errMoveCancelled = apierr.Conflict("MOVE_CANCELLED", "The move was cancelled.", nil)
	errMoveTooLate   = apierr.Conflict("MOVE_TOO_LATE", "The session already continues in its new place, so the move can no longer be cancelled.", nil)
	errSessionMoving = apierr.Conflict("SESSION_MOVING", "Another move of this session is in progress, so its agent stays stopped.", nil)
	// The next try can work, so these are no final refusals.
	errMoveSessionLeft  = apierr.Unavailable("MOVE_SESSION_LEFT", "The session this move started to make on this computer could not be removed yet, so the move is not cancelled. Try again in a moment.")
	errMoveNotSettled   = apierr.Unavailable("MOVE_NOT_SETTLED", "Orchestrator could not finish updating the local folder for the session that moved to Cloud.")
	errMoveAgentRunning = apierr.Unavailable("MOVE_AGENT_RUNNING", "The agent this move started on this computer could not be stopped yet, so the move is not cancelled. Try again in a moment.")
)

func moveSettlementError(worktree string, err error) error {
	var locked *sessionmove.IndexLockedError
	switch {
	case errors.Is(err, sessionmove.ErrRemoteUnreachable), errors.Is(err, sessionmove.ErrRemoteStalled):
		return apierr.Unavailable("MOVE_NOT_SETTLED", "Orchestrator could not reach GitHub to verify the pushed commit for "+worktree+". Check your connection.")
	case errors.Is(err, sessionmove.ErrRemoteAuth):
		return apierr.Unavailable("MOVE_NOT_SETTLED", "Orchestrator could not verify the pushed commit on GitHub. Check your Git credentials for "+worktree+".")
	case errors.Is(err, sessionmove.ErrOperationInProgress):
		return apierr.Unavailable("MOVE_FOLDER_BUSY", "The session runs in Orchestrator Cloud, but a merge or rebase is unfinished in its folder here, "+worktree+". Finish or abort it so that the session can be archived here.")
	case errors.As(err, &locked):
		return apierr.Unavailable("MOVE_FOLDER_BUSY", "The session runs in Orchestrator Cloud, but git is locked in its folder here. If no git command is running there, delete "+locked.Lock+".")
	default:
		return nil
	}
}

type moveCancelStore interface {
	CancelMove(ctx context.Context, moveID string, at time.Time) error
	CancelSessionMove(ctx context.Context, id domain.SessionID, moveID string, at time.Time) (bool, error)
	MoveCancelled(ctx context.Context, moveID string) (bool, error)
}

// moveWork is a request of a move that runs now.
type moveWork struct {
	moveID    string
	exporting domain.SessionID
	cancel    context.CancelCauseFunc
	ended     chan struct{}
}

// movePlacementStore records the branches a move is placing here, so that they
// can go back even after this daemon stopped.
type movePlacementStore interface {
	RecordMovePlacement(ctx context.Context, placed domain.MovePlacement) error
	ListMovePlacements(ctx context.Context, moveID string) ([]domain.MovePlacement, error)
	ForgetMovePlacement(ctx context.Context, placed domain.MovePlacement, passOn bool) error
	ForgetMovePlacements(ctx context.Context, moveID string) ([]domain.MovePlacement, error)
}

// moveHere is one request that imports a move, and the branches it placed. A
// retry of the same move is another, and never undoes this one's.
type moveHere struct {
	moveID  string
	placed  []domain.MovePlacement
	release func()
}

// holdBranch waits until no other import places branch or puts it back, so that
// one that fails never takes back a branch the next one builds on.
func (s *Service) holdBranch(ctx context.Context, branch string) (release func(), err error) {
	c := &s.cloudMoves
	for {
		c.mu.Lock()
		held, busy := c.branches[branch]
		if !busy {
			ended := make(chan struct{})
			if c.branches == nil {
				c.branches = map[string]chan struct{}{}
			}
			c.branches[branch] = ended
			c.mu.Unlock()
			return func() {
				c.mu.Lock()
				defer c.mu.Unlock()
				delete(c.branches, branch)
				close(ended)
			}, nil
		}
		c.mu.Unlock()
		select {
		case <-held:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

const (
	// moveStopLimit bounds the wait for a cancelled request, which can change
	// nothing more by then and only take long to clean up.
	moveStopLimit = 15 * time.Second
	moveUndoLimit = time.Minute
)

// cancellable runs a request of a move so that a cancel ends it. exporting is
// the session it exports, if any.
func cancellable[T any](ctx context.Context, s *Service, moveID string, exporting domain.SessionID, run func(context.Context) (T, error)) (T, error) {
	var none T
	work := &moveWork{moveID: moveID, exporting: exporting, ended: make(chan struct{})}
	ctx, work.cancel = context.WithCancelCause(ctx)
	defer work.cancel(nil)
	s.cloudMoves.mu.Lock()
	cancelled, err := s.moveCancelled(ctx, moveID)
	if err == nil && !cancelled && s.cloudMoves.resuming[exporting] > 0 {
		err = toAPIError(sessionmanager.ErrOperationInProgress)
	}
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

// ResumeAgentAfterMove is ResumeAgent for the cancelled move moveID. A newer
// move, such as one another desktop started since, needs the agent stopped.
func (s *Service) ResumeAgentAfterMove(ctx context.Context, id domain.SessionID, moveID string) (ResumeAgentOutcome, error) {
	return s.resumeAgentGreeting(ctx, id, func(ctx context.Context, id domain.SessionID) (sessionmanager.RestoreResult, error) {
		s.cloudMoves.mu.Lock()
		exporting := slices.ContainsFunc(s.cloudMoves.work, func(w *moveWork) bool { return w.exporting == id && w.moveID != moveID })
		if !exporting {
			if s.cloudMoves.resuming == nil {
				s.cloudMoves.resuming = map[domain.SessionID]int{}
			}
			s.cloudMoves.resuming[id]++
		}
		s.cloudMoves.mu.Unlock()
		if exporting {
			// Not ErrSessionMoving: until it records its move it can still fail, and this resume is needed.
			return sessionmanager.RestoreResult{}, sessionmanager.ErrOperationInProgress
		}
		defer func() {
			s.cloudMoves.mu.Lock()
			defer s.cloudMoves.mu.Unlock()
			s.cloudMoves.resuming[id]--
			if s.cloudMoves.resuming[id] == 0 {
				delete(s.cloudMoves.resuming, id)
			}
		}()
		return s.manager.ResumeAgentAfterMove(ctx, id, moveID)
	})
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
	if err := s.recordMoveHereCancelled(ctx, store, moveID); err != nil {
		return err
	}
	s.stopMove(ctx, moveID)
	if err := s.removeMoveHere(ctx, moveID); err != nil {
		return err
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

// removeMoveHere removes what a cancelled import left when this daemon stopped
// during it. One still ending puts back what it made itself.
func (s *Service) removeMoveHere(ctx context.Context, moveID string) error {
	s.cloudMoves.mu.Lock()
	working := s.cloudMoves.working(moveID)
	s.cloudMoves.mu.Unlock()
	if working {
		return nil
	}
	rec, found, err := s.store.GetSessionByClientRequestID(ctx, moveID)
	if err != nil {
		return err
	}
	if found && !rec.IsTerminated {
		if _, err := s.RollbackSpawn(ctx, rec.ID); err != nil {
			s.moveLog().WarnContext(ctx, "move: remove the cancelled import's session", "session", rec.ID, "err", err)
			return errMoveSessionLeft
		}
	}
	var placed []domain.MovePlacement
	if store, ok := s.store.(movePlacementStore); ok {
		if placed, err = store.ListMovePlacements(ctx, moveID); err != nil {
			return err
		}
		if len(placed) > 0 {
			release, err := s.holdBranch(ctx, placed[0].Branch)
			if err != nil {
				return err
			}
			defer release()
			// The import it waited for can have taken them over.
			if placed, err = store.ListMovePlacements(ctx, moveID); err != nil {
				return err
			}
		}
	}
	s.undoMoveHere(ctx, &moveHere{moveID: moveID, placed: placed})
	return nil
}

func (s *Service) recordMoveHereCancelled(ctx context.Context, store moveCancelStore, moveID string) error {
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	for here := range s.cloudMoves.starting {
		if here.moveID == moveID {
			return errMoveTooLate
		}
	}
	rec, found, err := s.store.GetSessionByClientRequestID(ctx, moveID)
	if err != nil {
		return err
	}
	if found && agentRecorded(rec) {
		return errMoveTooLate
	}
	return store.CancelMove(ctx, moveID, s.clock().UTC())
}

// startMovedSession makes a move here final; it fails when a cancel came first.
func (s *Service) startMovedSession(ctx context.Context, here *moveHere) error {
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	cancelled, err := s.moveCancelled(ctx, here.moveID)
	if err != nil {
		return err
	}
	if cancelled {
		return errMoveCancelled
	}
	if s.cloudMoves.starting == nil {
		s.cloudMoves.starting = map[*moveHere]struct{}{}
	}
	s.cloudMoves.starting[here] = struct{}{}
	return nil
}

func (s *Service) movedSessionStarted(here *moveHere) {
	s.cloudMoves.mu.Lock()
	defer s.cloudMoves.mu.Unlock()
	delete(s.cloudMoves.starting, here)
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

// recordPlacement keeps where a branch the move is about to take was, which can
// be where the move wants it.
func (s *Service) recordPlacement(ctx context.Context, here *moveHere, repo, branch, tip string) func(was string) error {
	return func(was string) error {
		placed := domain.MovePlacement{MoveID: here.moveID, Repo: repo, Branch: branch, Tip: tip, Was: was}
		if store, ok := s.store.(movePlacementStore); ok {
			if err := store.RecordMovePlacement(ctx, placed); err != nil {
				return err
			}
		}
		if was != tip {
			here.placed = append(here.placed, placed)
		}
		return nil
	}
}

// keepPlacements forgets where the branches a finished import took were, also
// for an earlier move that stopped halfway: its cancel must not move them now.
func (s *Service) keepPlacements(ctx context.Context, moveID string) {
	if store, ok := s.store.(movePlacementStore); ok {
		ctx = context.WithoutCancel(ctx)
		kept, err := store.ForgetMovePlacements(ctx, moveID)
		for _, placed := range kept {
			err = errors.Join(err, sessionmove.ForgetPlaced(ctx, placed.MoveID, placed.Repo, placed.Branch))
		}
		if err != nil {
			s.moveLog().WarnContext(ctx, "move: forget the placed branches", "move", moveID, "err", err)
		}
	}
}

func (s *Service) unplace(ctx context.Context, placed domain.MovePlacement) error {
	own, err := sessionmove.UnplaceBranch(ctx, placed)
	if err != nil {
		return err
	}
	if store, ok := s.store.(movePlacementStore); ok {
		if err := store.ForgetMovePlacement(ctx, placed, own); err != nil {
			return err
		}
	}
	return sessionmove.ForgetPlaced(ctx, placed.MoveID, placed.Repo, placed.Branch)
}

// undoMoveHere puts the branches of an import that failed back. A worktree its
// spawn kept, as Setup left files in it, stays but no longer holds the branch.
func (s *Service) undoMoveHere(ctx context.Context, here *moveHere) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), moveUndoLimit)
	defer cancel()
	if rec, found, err := s.store.GetSessionByClientRequestID(ctx, here.moveID); err == nil && found && rec.IsTerminated && !rec.ClientRequestCommitted {
		_ = s.eachMovedWorktree(ctx, rec, sessionmove.ReleaseBranch)
	}
	var err error
	for _, placed := range here.placed {
		err = errors.Join(err, s.unplace(ctx, placed))
	}
	if err != nil {
		s.moveLog().WarnContext(ctx, "move: put the branches back", "move", here.moveID, "err", err)
	}
}
