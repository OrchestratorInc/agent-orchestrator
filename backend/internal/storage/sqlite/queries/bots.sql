-- Bots (local) and the repos each bot owns. Bots are unrelated to projects.
-- Names are unique per owner; duplicates surface as domain.ErrBotNameExists
-- in the store. There is no archive: a bot is deleted.

-- name: InsertBot :exec
-- A new bot has no home session yet: no session can belong to it before its
-- row exists. SetBotHomeSession links one later.
INSERT INTO bots (
    id, owner_id, name, color, objective, settings, runtime,
    created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetBot :one
SELECT * FROM bots WHERE id = ?;

-- name: ListBotsByOwner :many
SELECT * FROM bots
WHERE owner_id = ?
ORDER BY created_at, id;

-- name: UpdateBotDefinition :execrows
UPDATE bots
SET name = ?, color = ?, objective = ?, settings = ?, updated_at = ?
WHERE id = ?;

-- name: SetBotHomeSession :execrows
UPDATE bots SET home_session_id = ?, updated_at = ? WHERE id = ?;

-- name: DeleteBot :execrows
DELETE FROM bots WHERE id = ?;

-- name: InsertBotRepo :exec
INSERT INTO bot_repos (
    id, bot_id, name, path, origin_url, default_branch, setup, added_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?);

-- name: UpdateBotRepo :execrows
UPDATE bot_repos
SET name = ?, path = ?, origin_url = ?, default_branch = ?, setup = ?
WHERE id = ? AND bot_id = ?;

-- name: ListBotRepos :many
SELECT * FROM bot_repos WHERE bot_id = ? ORDER BY added_at, name;

-- name: GetBotRepoByName :one
SELECT * FROM bot_repos WHERE bot_id = ? AND name = ?;

-- name: DeleteBotRepo :execrows
DELETE FROM bot_repos WHERE id = ? AND bot_id = ?;

-- name: GetBotRepoOwner :one
SELECT bot_id FROM bot_repos WHERE id = ?;

-- name: GetSessionBot :one
SELECT bot_id FROM sessions WHERE id = ?;

-- name: InsertSessionBotRepo :exec
INSERT INTO session_bot_repos (session_id, bot_repo_id, position) VALUES (?, ?, ?);

-- name: ListSessionBotRepoIDs :many
SELECT bot_repo_id FROM session_bot_repos WHERE session_id = ? ORDER BY position;
