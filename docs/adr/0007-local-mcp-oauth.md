# 7. Local MCP: one token-gated route and an OAuth server on the loopback listener

Date: 2026-11-28
Status: Accepted

## Context

MCP clients outside Orchestrator, starting with Claude Code on the same Mac,
should be able to see projects, talk to a project's orchestrator, start workers,
and wait for events. MCP's Streamable HTTP transport serves this from a single
HTTP endpoint, and MCP's authorization spec expects that endpoint to be an
OAuth 2.1 protected resource. Clients such as Claude Code discover the sign-in
from a `401` with `WWW-Authenticate`, register themselves, and complete an
authorization-code flow with PKCE in the user's browser.

The AGENTS.md hard rule says the daemon's primary (loopback) listener stays bound
to `127.0.0.1` and unauthenticated. That rule exists so the desktop renderer and
the `ao` CLI keep working without credentials. An MCP endpoint is a different
kind of caller: a third-party app the user approves once, which should be named,
limited to the access the user chose, and revocable.

## Decision

On the loopback listener only:

1. **`POST /api/v1/mcp` requires an MCP OAuth bearer token.** The token maps to a
   caller (the approved app and its scope, `read` or `full`). Every other route on
   the loopback listener stays unauthenticated, exactly as before. The route also
   refuses any request carrying an `Origin` header or a non-loopback `Host`, the
   same check `/shutdown` uses, so a web page cannot reach it.
2. **The daemon is its own OAuth authorization server.** These routes are
   unauthenticated by necessity, because they are how a client obtains a token:
   - `GET /.well-known/oauth-protected-resource` (and its `/api/v1/mcp` suffix form)
   - `GET /.well-known/oauth-authorization-server`
   - `POST /oauth/register` (dynamic client registration)
   - `GET`/`POST /oauth/authorize` (the approval page)
   - `POST /oauth/token`
   - `POST /oauth/revoke`

   They answer only for a loopback `Host`. Registration accepts loopback redirect
   URIs only. Approval requires a one-time pairing code that only the desktop
   Settings screen or `ao mcp pair` can issue, so neither a web page nor a client
   can approve itself. PKCE (S256) is required. Tokens are stored as SHA-256
   hashes; access tokens last one hour, refresh tokens thirty days and rotate on
   every use, and reusing an old refresh token revokes the grant.
3. **The LAN listener does not serve any of this.** `/api/v1/mcp`, `/oauth/`,
   and `/.well-known/oauth-` are added to `lanControlBlockedPrefixes`, so the
   phone-facing socket and the tunnels that wrap it answer `404`.
4. **Managing approved apps is renderer-only.** `GET /api/v1/mcp/apps`,
   `DELETE /api/v1/mcp/apps/{id}`, and `POST /api/v1/mcp/pairing-code` accept the
   exact renderer origins or native requests (the CLI), like other
   account-management routes.

## Consequences

The loopback listener is still unauthenticated for the desktop and the CLI. Any
program running as the user can still call the REST API directly, just as the
`ao` CLI does. Local MCP OAuth is therefore not a sandbox against malware already
running as the user. What it adds is per-app identity, least privilege (a
read-only app cannot spawn, send, or kill), an audit line per tool call, and
revocation, using the sign-in flow MCP clients already implement.

Web pages gain nothing: they cannot send a request without an `Origin`, cannot
read the pairing code, and the approval form is protected by a CSRF token and
`frame-ancestors 'none'`.

This ADR does not authorize exposing `/api/v1/mcp` or the OAuth routes on the
LAN listener, through a managed tunnel, or on any other bind. Doing that needs
its own ADR, as does any further token-gated or unauthenticated route on the
loopback listener.
