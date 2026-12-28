-- name: InsertCancelledMove :exec
INSERT INTO cancelled_moves (move_id, cancelled_at) VALUES (?, ?) ON CONFLICT (move_id) DO NOTHING;

-- name: DeleteCancelledMovesBefore :exec
DELETE FROM cancelled_moves WHERE cancelled_at < ?;

-- name: IsMoveCancelled :one
SELECT EXISTS (SELECT 1 FROM cancelled_moves WHERE move_id = ?);

-- name: EndCancelledSessionMove :execrows
-- Matches a session that has not moved, whatever move it has in progress.
UPDATE sessions SET
    move_started = CASE WHEN move_started = sqlc.arg(move_id) THEN '' ELSE move_started END,
    updated_at = CASE WHEN move_started = sqlc.arg(move_id) THEN sqlc.arg(updated_at) ELSE updated_at END
WHERE id = sqlc.arg(id) AND moved_to = '';

-- name: InsertMoveCloneFolder :exec
INSERT INTO move_clone_folders (path, created_at) VALUES (?, ?) ON CONFLICT (path) DO NOTHING;

-- name: DeleteMoveCloneFolder :exec
DELETE FROM move_clone_folders WHERE path = ?;

-- name: ListMoveCloneFolders :many
SELECT path FROM move_clone_folders ORDER BY path;

-- name: UpsertMovePlacement :exec
INSERT INTO move_placements (move_id, repo, branch, tip, was, placed_at) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (move_id, repo, branch) DO UPDATE SET tip = excluded.tip, was = excluded.was, placed_at = excluded.placed_at;

-- name: ListMovePlacements :many
SELECT repo, branch, tip, was FROM move_placements WHERE move_id = ? ORDER BY repo, branch;

-- name: DeleteMovePlacements :exec
DELETE FROM move_placements WHERE move_id = ?;

-- name: DeleteMovePlacement :exec
DELETE FROM move_placements WHERE move_id = ? AND repo = ? AND branch = ?;

-- name: DeleteBranchPlacements :exec
DELETE FROM move_placements WHERE repo = ? AND branch = ?;
