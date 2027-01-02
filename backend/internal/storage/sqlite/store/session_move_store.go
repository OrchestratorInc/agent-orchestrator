package store

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// cancelledMoveLife is how long a cancelled move's id is refused, far longer
// than a request of it can take to arrive.
const cancelledMoveLife = 90 * 24 * time.Hour

// CancelMove records that the person cancelled a move, so nothing of it is
// taken from now on.
func (s *Store) CancelMove(ctx context.Context, moveID string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "cancel move", func(q *gen.Queries) error { return cancelMove(ctx, q, moveID, at) })
}

func cancelMove(ctx context.Context, q *gen.Queries, moveID string, at time.Time) error {
	if err := q.DeleteCancelledMovesBefore(ctx, at.Add(-cancelledMoveLife)); err != nil {
		return err
	}
	return q.InsertCancelledMove(ctx, gen.InsertCancelledMoveParams{MoveID: moveID, CancelledAt: at})
}

// CancelSessionMove is CancelMove for a move of session id to AO Cloud, which
// it also ends here. It returns ok=false, and records nothing, for a session
// that already moved, or does not exist.
func (s *Store) CancelSessionMove(ctx context.Context, id domain.SessionID, moveID string, at time.Time) (ok bool, err error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	err = s.inTx(ctx, "cancel session move", func(q *gen.Queries) error {
		rows, err := q.EndCancelledSessionMove(ctx, gen.EndCancelledSessionMoveParams{MoveID: moveID, UpdatedAt: at, ID: id})
		if err != nil || rows == 0 {
			return err
		}
		ok = true
		return cancelMove(ctx, q, moveID, at)
	})
	return ok && err == nil, err
}

// MoveCancelled reports whether the person cancelled a move.
func (s *Store) MoveCancelled(ctx context.Context, moveID string) (bool, error) {
	cancelled, err := s.qr.IsMoveCancelled(ctx, moveID)
	if err != nil {
		return false, errors.Errorf("read cancelled move: %w", err)
	}
	return cancelled, nil
}

// RecordMovePlacement keeps where a branch was that a move is about to place.
func (s *Store) RecordMovePlacement(ctx context.Context, placed domain.MovePlacement) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.UpsertMovePlacement(ctx, gen.UpsertMovePlacementParams{
		MoveID: placed.MoveID, Repo: placed.Repo, Branch: placed.Branch, Tip: placed.Tip, Was: placed.Was,
	})
}

// ListMovePlacements returns what RecordMovePlacement kept for a move.
func (s *Store) ListMovePlacements(ctx context.Context, moveID string) ([]domain.MovePlacement, error) {
	rows, err := s.qr.ListMovePlacements(ctx, moveID)
	placed := make([]domain.MovePlacement, 0, len(rows))
	for _, row := range rows {
		placed = append(placed, domain.MovePlacement(row))
	}
	return placed, err
}

// ForgetMovePlacement drops one of them once its branch is back, or has moved
// on. With passOn, a move that placed the branch on top of it then puts it back
// to where this one found it.
func (s *Store) ForgetMovePlacement(ctx context.Context, placed domain.MovePlacement, passOn bool) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "forget move placement", func(q *gen.Queries) error {
		if err := q.DeleteMovePlacement(ctx, gen.DeleteMovePlacementParams{MoveID: placed.MoveID, Repo: placed.Repo, Branch: placed.Branch}); err != nil || !passOn {
			return err
		}
		return q.MovePlacementsPast(ctx, gen.MovePlacementsPastParams{Was: placed.Was, Repo: placed.Repo, Branch: placed.Branch, Tip: placed.Tip})
	})
}

// ForgetMovePlacements drops what is kept for the branches of a move that
// stay, also what another move recorded before it. A newer move's stays, as an
// old import can be answered again. It returns what it dropped.
func (s *Store) ForgetMovePlacements(ctx context.Context, moveID string) ([]domain.MovePlacement, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	rows, err := s.qw.DeleteMovePlacements(ctx, moveID)
	dropped := make([]domain.MovePlacement, 0, len(rows))
	for _, row := range rows {
		dropped = append(dropped, domain.MovePlacement(row))
	}
	return dropped, err
}

// AddMoveCloneFolder records a folder a move clones into until RemoveMoveCloneFolder.
func (s *Store) AddMoveCloneFolder(ctx context.Context, path string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.InsertMoveCloneFolder(ctx, gen.InsertMoveCloneFolderParams{Path: path, CreatedAt: at})
}

// RemoveMoveCloneFolder forgets a folder that is gone, or that holds a finished clone.
func (s *Store) RemoveMoveCloneFolder(ctx context.Context, path string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.qw.DeleteMoveCloneFolder(ctx, path)
}

// ListMoveCloneFolders returns the folders AddMoveCloneFolder recorded.
func (s *Store) ListMoveCloneFolders(ctx context.Context) ([]string, error) {
	return s.qr.ListMoveCloneFolders(ctx)
}
