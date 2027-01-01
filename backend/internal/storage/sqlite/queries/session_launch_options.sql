-- name: GetSessionLaunchOptions :one
SELECT launch_options FROM sessions WHERE id = ?;

-- name: SetSessionLaunchOptions :exec
UPDATE sessions SET launch_options = ? WHERE id = ?;

-- name: SetSwitchedSessionLaunchOptions :exec
UPDATE sessions SET launch_options = ?, move_effort_override = ? WHERE id = ?;
