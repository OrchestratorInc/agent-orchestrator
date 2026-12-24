-- name: GetAwakeDocument :one
SELECT document FROM awake_state WHERE id = 1;

-- name: SaveAwakeDocument :exec
UPDATE awake_state SET document = ? WHERE id = 1;
