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
INSERT INTO move_placements (move_id, repo, branch, tip, was, placed_order)
VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(placed_order), 0) + 1 FROM move_placements))
ON CONFLICT (move_id, repo, branch) DO UPDATE SET tip = excluded.tip, was = excluded.was, placed_order = excluded.placed_order
WHERE excluded.was <> excluded.tip;

-- name: ListMovePlacements :many
SELECT move_id, repo, branch, tip, was FROM move_placements WHERE move_id = ? ORDER BY repo, branch;

-- name: DeleteMovePlacements :many
-- Also what other moves recorded before this one took their branches.
DELETE FROM move_placements WHERE EXISTS (
    SELECT 1 FROM move_placements AS own
    WHERE own.move_id = ? AND own.repo = move_placements.repo AND own.branch = move_placements.branch
      AND own.placed_order >= move_placements.placed_order
) RETURNING move_id, repo, branch, tip, was;

-- name: DeleteMovePlacement :exec
DELETE FROM move_placements WHERE move_id = ? AND repo = ? AND branch = ?;

-- name: MovePlacementsPast :exec
-- A move that found the branch where another placed it puts it back to where that one found it.
UPDATE move_placements SET was = sqlc.arg(was)
WHERE repo = sqlc.arg(repo) AND branch = sqlc.arg(branch) AND was = sqlc.arg(tip);
