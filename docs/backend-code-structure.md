# Backend code structure

Which package owns what in the Go backend, and where new code goes. For behavior
and data flow, read [architecture.md](architecture.md).

All paths are under `backend/`. `go doc ./internal/<package>` prints the purpose
of a package that is not listed here.

## Layers

```mermaid
graph TD
    Entry["cli, httpd, terminal<br/>protocol only"] --> Service["service/*<br/>use cases and read models"]
    Service --> Core["session_manager, lifecycle, review, observe<br/>multi-step commands and fact reduction"]
    Core --> Ports["ports<br/>interfaces to external systems"]
    Adapters["adapters/*<br/>agents, runtimes, workspaces, SCM"] --> Ports
    Core --> Store["storage/sqlite, cdc"]
    Ports --> Domain["domain<br/>shared vocabulary"]
    Daemon["daemon<br/>wires everything"] -.-> Entry
    Daemon -.-> Service
    Daemon -.-> Core
    Daemon -.-> Adapters
```

`cli` reaches the rest over HTTP, not by import.

## Package ownership

| Package | Owns | Keep out |
| --- | --- | --- |
| `pkg/*` | Go API imported by other modules: status contract, agent runtime mechanics, credentials, rendering, provider drivers | Product workflows, storage implementations and host authorization |
| `internal/domain` | IDs, enums, durable fact records, status vocabulary | HTTP DTOs, CLI output, sqlc rows, provider payloads |
| `internal/ports` | Interfaces that core code consumes and adapters implement, with their config structs | Resource read models, one-off internal interfaces |
| `internal/service/*` | One package per product resource: use cases, validation, user-facing errors, read models, derived display status | Routing and status codes, process control, raw sqlc rows |
| `internal/session_manager` | Multi-step session commands with rollback: spawn, kill, restore, handoff, cleanup | HTTP decoding, list/get read models |
| `internal/lifecycle` | The only writer of durable session lifecycle facts; agent nudges from PR facts | Display status, PR row writes |
| `internal/observe/*` | Loops that poll SCM, runtimes, trackers and usage, and report facts | Product decisions |
| `internal/review` | Reviewer runs and their lifecycle | HTTP and UI concerns |
| `internal/storage/sqlite` | Connection setup, migrations, queries, generated code, stores | Display rules, API types |
| `internal/cdc` | Tailing `change_log` and fanning events out | Terminal bytes, schema ownership |
| `internal/terminal` | Terminal attach and framing, independent of HTTP | WebSocket upgrades. It must not import `httpd` |
| `internal/httpd` | Routing, middleware, listeners, DTOs, error envelopes, OpenAPI, WebSocket upgrades | Product logic, adapter and store access |
| `internal/cli` | The `ao` command: daemon discovery, HTTP calls, output, process control | Product logic, adapter and store access |
| `internal/adapters/*` | One implementation of a port per external system | Product workflows |
| `internal/daemon` | Production wiring, startup and shutdown order | Business logic |
| `internal/config` | Environment configuration. Variables are listed in [cli/README.md](cli/README.md) | |

`service/session` is the API boundary for sessions; `session_manager` is the
engine behind it.

A concept belongs in `domain` when AO would still use it after replacing HTTP,
the CLI, SQLite, every SCM provider and every agent.

## Import rules for new code

- `domain` imports nothing from `internal/` except error helpers. `ports` adds only `domain`.
- Adapters import `ports`, `domain` and small utility packages. They do not import services, managers, `httpd` or `cli`.
- Services reach external systems through `ports`, not through a concrete adapter.
- Controllers call a service. They do not open stores or adapters.
- Only `daemon` constructs production adapters and hands them out.
- Shared provider packages may reuse internal adapters and port types behind public aliases; an external host must not need an `internal/` import.

Existing code breaks some of these: several services import adapters directly or
return `httpd/apierr` errors, a few controllers use `session_manager` or a SQLite
store, some adapters use `observe` helpers, and offline `ao` commands open SQLite.
Do not copy those imports into new code.

## Where to define an interface

- One consumer: in the consuming package, with only the methods it calls.
- Several core consumers of an external capability: in `ports`.
- Controllers: the service's interface.
- Constructors return the concrete type unless callers need an interface.

## Adding code

**An HTTP route**

1. Put the behavior in a `service/*` package.
2. Add the controller method in `internal/httpd/controllers/`, with its shapes in `dto.go`, and mount it in the controller's `Register` method. Wire a new controller into `internal/httpd/api.go`. `Register` runs under the REST request timeout, so mount a long-lived stream (SSE) from a separate method outside that group, as `NotificationsController.RegisterStream` does.
3. Add the operation to `internal/httpd/apispec/specgen/build.go`.
4. If agent tokens should be able to call it, add it to the action catalog in `internal/access/catalog.go`, with its level and where its project comes from. The daemon refuses a token on any route that is not there ([cli/README.md](cli/README.md#adding-new-commands)).
5. From the repo root, run `npm run api`, then `cd backend && go test ./internal/access/ ./internal/httpd/...`.

**A product resource**

1. Add shared IDs and vocabulary to `domain`.
2. Add a migration with `npm run migration:create -- <name>`, queries, and a store; run `npm run sqlc` and `npm run sqlite:snapshot`.
3. Add `service/<resource>`, and a port with an adapter if it needs an external system.
4. Wire it in `daemon`.

**An agent harness**

1. Implement the agent port in `internal/adapters/agent/<name>/`. Every file it writes into a workspace must be gitignored.
2. Add it to the registries it supports. Terminal, Chat and reviewer support are separate: `internal/adapters/agent/registry/`, `internal/adapters/chatdriver/registry/`, `internal/adapters/reviewer/registry.go`.
3. Declare its version-refresh support ([harness-version-refresh.md](harness-version-refresh.md)). The registry contract tests check it.
