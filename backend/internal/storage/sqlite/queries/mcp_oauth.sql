-- Clients and grants of the daemon's MCP OAuth server (ADR 0007). Grants hold
-- only token hashes.

-- name: InsertMCPClient :exec
INSERT INTO mcp_oauth_clients (id, name, redirect_uris, created_at)
VALUES (?, ?, ?, ?);

-- name: SelectMCPClient :one
SELECT * FROM mcp_oauth_clients WHERE id = ?;

-- name: CountUnapprovedMCPClients :one
SELECT COUNT(*) FROM mcp_oauth_clients c
WHERE NOT EXISTS (SELECT 1 FROM mcp_oauth_grants g WHERE g.client_id = c.id);

-- name: DeleteUnapprovedMCPClientsBefore :execrows
DELETE FROM mcp_oauth_clients
WHERE mcp_oauth_clients.created_at < sqlc.arg(before)
  AND NOT EXISTS (SELECT 1 FROM mcp_oauth_grants g WHERE g.client_id = mcp_oauth_clients.id);

-- name: InsertMCPGrant :exec
INSERT INTO mcp_oauth_grants (
    id, client_id, scope, resource,
    access_token_hash, access_expires_at,
    refresh_token_hash, refresh_expires_at,
    created_at, last_used_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: SelectMCPGrantByAccessHash :one
SELECT g.*, c.name AS client_name
FROM mcp_oauth_grants g JOIN mcp_oauth_clients c ON c.id = g.client_id
WHERE g.access_token_hash = ?;

-- name: SelectMCPGrantByRefreshHash :one
SELECT g.*, c.name AS client_name
FROM mcp_oauth_grants g JOIN mcp_oauth_clients c ON c.id = g.client_id
WHERE g.refresh_token_hash = ?;

-- name: SelectMCPGrantIDByPreviousRefreshHash :one
SELECT id FROM mcp_oauth_grants WHERE previous_refresh_hash = ? AND previous_refresh_hash <> '';

-- name: RotateMCPGrant :execrows
UPDATE mcp_oauth_grants
SET access_token_hash = sqlc.arg(access_token_hash),
    access_expires_at = sqlc.arg(access_expires_at),
    refresh_token_hash = sqlc.arg(refresh_token_hash),
    refresh_expires_at = sqlc.arg(refresh_expires_at),
    previous_refresh_hash = refresh_token_hash,
    last_used_at = sqlc.arg(last_used_at)
WHERE id = sqlc.arg(id) AND refresh_token_hash = sqlc.arg(old_refresh_token_hash);

-- name: TouchMCPGrant :exec
UPDATE mcp_oauth_grants SET last_used_at = ? WHERE id = ?;

-- name: ListMCPGrants :many
SELECT g.*, c.name AS client_name
FROM mcp_oauth_grants g JOIN mcp_oauth_clients c ON c.id = g.client_id
ORDER BY g.created_at, g.id;

-- name: DeleteMCPGrant :execrows
DELETE FROM mcp_oauth_grants WHERE id = ?;

-- name: DeleteExpiredMCPGrantsBefore :execrows
DELETE FROM mcp_oauth_grants WHERE refresh_expires_at < sqlc.arg(before);
