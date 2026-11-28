-- +goose Up
-- MCP clients that registered with the daemon's OAuth server (ADR 0007).
-- redirect_uris is a JSON array of loopback URIs. A client with no grant was
-- never approved and is pruned after a day.
CREATE TABLE mcp_oauth_clients (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    redirect_uris TEXT NOT NULL CHECK (json_valid(redirect_uris)),
    created_at    TIMESTAMP NOT NULL
);

-- One approval of one client. Only SHA-256 hashes of tokens are stored.
-- previous_refresh_hash is the refresh token rotated away last, kept to detect
-- reuse. Revoking an app deletes its rows.
CREATE TABLE mcp_oauth_grants (
    id                    TEXT PRIMARY KEY,
    client_id             TEXT NOT NULL REFERENCES mcp_oauth_clients(id) ON DELETE CASCADE,
    scope                 TEXT NOT NULL CHECK (scope IN ('read', 'full')),
    resource              TEXT NOT NULL,
    access_token_hash     TEXT NOT NULL UNIQUE,
    access_expires_at     TIMESTAMP NOT NULL,
    refresh_token_hash    TEXT NOT NULL UNIQUE,
    refresh_expires_at    TIMESTAMP NOT NULL,
    previous_refresh_hash TEXT NOT NULL DEFAULT '',
    created_at            TIMESTAMP NOT NULL,
    last_used_at          TIMESTAMP NOT NULL
);
CREATE INDEX idx_mcp_oauth_grants_client ON mcp_oauth_grants(client_id);
CREATE INDEX idx_mcp_oauth_grants_previous_refresh ON mcp_oauth_grants(previous_refresh_hash) WHERE previous_refresh_hash <> '';

-- +goose Down
DROP TABLE mcp_oauth_grants;
DROP TABLE mcp_oauth_clients;
