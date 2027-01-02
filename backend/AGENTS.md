# Backend guide

Go daemon and `ao` CLI. The repo-wide rules in [../AGENTS.md](../AGENTS.md) also apply.

## Where things are

| Need | Look in |
| --- | --- |
| CLI commands | `internal/cli/` |
| HTTP controllers and DTOs | `internal/httpd/controllers/` |
| Product use cases and read models | `internal/service/` |
| Session spawn, kill, restore, handoff | `internal/session_manager/` |
| Durable session facts and status | `internal/lifecycle/`, `pkg/contract/status.go` |
| Agent, Chat and reviewer registries | `internal/adapters/agent/registry/`, `internal/adapters/chatdriver/registry/`, `internal/adapters/reviewer/registry.go` |
| Interfaces to external systems | `internal/ports/` |
| Migrations, queries, stores | `internal/storage/sqlite/` |
| Production wiring | `internal/daemon/` |
| Real-daemon tests | `e2e/` |

Package ownership rules: [../docs/backend-code-structure.md](../docs/backend-code-structure.md). `pkg/` is imported by other modules: treat exported names there as a published API.

## Checks

```bash
go test ./internal/<package>/    # first
go build ./... && go vet ./...
npm --prefix .. run lint         # all tests, then golangci-lint v2.14.0
go test -race ./...              # CI runs with -race
```

## Go and CLI conventions

- The CLI calls daemon HTTP routes through the shared CLI client helpers. New commands do not open SQLite, spawn runtimes, or call adapters. Offline exceptions: `ao triage` reads bounded diagnostics and launches a coding agent directly, never starting the daemon or opening SQLite, and `ao import` writes SQLite only while the daemon is stopped.
- Do not port old in-process TypeScript CLI behavior that bypasses the daemon.
- Mirror request/response DTOs in the CLI instead of importing HTTP controller packages.
- Return CLI misuse as `usageError`. Agents branch on the exit codes, so keep them stable: `0` success, `1` failure, `2` usage error (including an unknown catalog action), `3` needs a person's answer, `4` a wait timed out, `5` refused by a grant or agent token. The full table is in [../docs/cli/README.md](../docs/cli/README.md).
- Keep Cobra commands in the relevant command file. When a command's tests clear the keep bar, table-test them like `internal/cli/*_test.go`.
- Preserve API error envelopes and request IDs when surfacing daemon errors.
- Take `context.Context` as the first argument of functions that do I/O or block.
- When `ao` behavior changes, update the matching page in `internal/skillassets/using-ao/commands/`.

## Storage

- Create a migration with `npm run migration:create -- <snake_case_name>` from the repo root, then append its ID and filename to `shippedMigrations` in `internal/storage/sqlite/migrate_burned_versions_test.go`. Never edit a merged one.
- After writing a migration's SQL, run `npm run sqlite:snapshot` from the repo root and commit `internal/storage/sqlite/schema_snapshot.sql`. A database with no schema is created from that file in one transaction instead of replaying every migration; a database that already has a schema is always migrated. `TestSchemaSnapshotIsCurrent` fails while the file does not match the migrations. Never hand-edit it.
- Never hand-edit `internal/storage/sqlite/gen/`. Change `queries/` or add a migration, then run `npm run sqlc`.
- Change events come from DB triggers into `change_log`. Do not emit CDC events from store methods.
- Status is derived at read time from `activity_state`, `is_terminated`, open approvals and questions, and PR facts. Never store it.

## Network listeners

- **Primary listener:** `127.0.0.1`, unauthenticated. `loopbackHostGuard` refuses any Host that is not loopback or `*.localhost`; the LAN listener shares the router without that guard. The one opt-in exception is a caller that presents an agent token (`Authorization: Bearer aoa_...`, set by `AO_TOKEN`): `internal/httpd/access_gate.go` holds it to that token's grant. A caller without a token stays unlimited, and no route may come to need a token.
- **LAN listener ("Connect Mobile"):** binds `0.0.0.0` only while the user has enabled it, and only behind the bearer-password `authMiddleware`. It binds `127.0.0.1` instead for a tunnel-only host and while **Use Tailscale** is on (`State.BindsLoopback`), except where it was turned on before `State.TailscaleOnly` existed: that computer keeps `0.0.0.0` until the setting is turned off and on. It never serves the loopback-gated control routes (`/shutdown`, internal telemetry control, mobile control). Direct LAN transport is plaintext, for trusted home networks.
- **Exactly two routes skip `authMiddleware`.** Any other needs its own ADR.
  - `GET /api/v1/identity` returns an opaque host ID and the mobile contract version, so a phone can confirm the machine before it sends a credential. Exact path, `GET` only, checked ahead of the lockout ([ADR 0003](../docs/adr/0003-unauthenticated-identity-probe.md)).
  - `POST /hooks/{key}` starts a "when called" automation and is checked by that automation's own random key and optional signature. One path segment, `POST` only ([ADR 0007](../docs/adr/0007-unauthenticated-automation-hook.md)).
- Authenticated `GET /api/v1/telemetry/identity` is available to a paired phone. It returns the Cloud user ID and GitHub login when present, never an email.
- Computer use reaches the LAN listener only through the authenticated `/api/v1/remote-computer-use` routes. They accept only a paired device's token and refuse every call until that device's row is on in Settings > Computer use agents > Other computers. The settings themselves stay loopback-only.
- The authenticated `/api/v1/received-skills` routes let the user's other computers keep their skills here, under `<dataDir>/received-skills/<device>` only. They are not catalog actions, so an agent token is refused, and view only access can only read them. The receiver validates every bundle itself.
- Side chats reach the LAN listener only through the authenticated `/api/v1/sessions/{id}/conversation/side-chats` routes. They need the same access as sending a message: view only access is refused even for reads, and they are not catalog actions, so an agent token is refused. `/api/v1/side-chats/launch` carries launch settings and `/mcp/side` is internal; both stay loopback-only.
- The authenticated `/api/v1/lend` WebSocket lets another computer's desktop serve this computer's browser and computer-use steps. It refuses agent tokens ([ADR 0009](../docs/adr/0009-lend-browser-and-screen.md)).
- Managed cloudflared and Tailscale HTTPS endpoints wrap the authenticated mobile path. They do not authorize exposing the primary listener or adding an unauthenticated route.
- Do not add any other network-facing bind. Background: [ADR 0001](../docs/adr/0001-lan-listener-for-mobile.md), [../CONTEXT.md](../CONTEXT.md).
