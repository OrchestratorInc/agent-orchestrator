# Development guide

How to set up, build, run, and test Agent Orchestrator locally.

## Prerequisites

| Tool       | Minimum version | Notes                                                                  |
| ---------- | --------------- | ---------------------------------------------------------------------- |
| Go         | 1.27.5          | `go version` to check; install via [go.dev](https://go.dev/dl/)        |
| Node.js    | 24              | `node --version`; `nvm use` reads `.nvmrc`; install via [nodejs.org](https://nodejs.org/) |
| npm        | 10              | Ships with Node.js                                                     |
| Nix (opt.) | -               | `nix develop` drops you into a shell with all deps; see [flake.nix](../flake.nix) |

Additional runtime dependencies for the daemon:

- **git** (for worktree creation and agent integration)
- **A running agent CLI** (Claude Code, Codex, Aider, etc.). See [the installation
  guide](https://docs.orchestrator.inc/installation).

## Project layout

```text
agent-orchestrator/
  backend/              # Go daemon (Cobra CLI, HTTP API, services, storage)
    cmd/ao/             # CLI entry point
    internal/           # All library code
      cli/              # CLI command implementations
      httpd/            # HTTP controllers, apispec, middleware
      service/          # Business logic layer
      domain/           # Domain types
      ports/            # Port interfaces (contracts)
      storage/          # SQLite migrations, queries, generated code
  frontend/             # Electron + React desktop app
    src/                # Renderer, main, preload, public manual (src/docs)
    e2e/                # Playwright end-to-end tests
  packages/
    mobile/             # React Native (Expo) mobile companion app
    product-ui/         # Presentation components, compiled by the desktop app
    shared/             # TypeScript shared by desktop and mobile
    cloud-client/       # Typed client for contracts/cloud
    ao*/                # Legacy npm CLI packages (frozen)
  scripts/              # Installers and CI helpers
  docs/                 # Architecture, ADRs, CLI docs, status
  CONTRIBUTING.md       # Contribution guide
```

[AGENTS.md](../AGENTS.md) has the full repo map and the checks to run for each kind
of change.

## Getting the code

```bash
git clone https://github.com/OrchestratorInc/agent-orchestrator.git
cd agent-orchestrator
npm ci
```

### Branching

```bash
git checkout -b ao/my-feature-branch origin/main
```

Keep your branch up to date by rebasing on main:

```bash
git fetch origin
git rebase origin/main
```

### Committing

Keep commits atomic. Use one logical change per commit. Stage related changes and
commit with a conventional message:

```bash
git add <files>
```

Commit message tags:

| Tag        | When to use                           |
| ---------- | ------------------------------------- |
| `feat`     | New feature                           |
| `fix`      | Bug fix                               |
| `docs`     | Documentation only                    |
| `test`     | Adding or fixing tests                |
| `refactor` | Code change with no functional change |
| `chore`    | Maintenance, tooling, dependencies    |

Use **trailers** to provide additional context:

```bash
git commit -m "fix: handle nil pointer in session lookup

The session resolver panicked when the store returned a nil session
without an error. Return ErrNotFound instead.

Signed-off-by: Your Name <your.email@example.com>
Co-authored-by: Contributor Name <contributor@example.com>"
```

## Backend

### Build

```bash
cd backend
go build ./...
```

### Run the daemon

```bash
cd backend
# Start the daemon (loopback HTTP server on 127.0.0.1)
go run ./cmd/ao daemon
```

The CLI is built with Cobra. From `backend/`, run `go run ./cmd/ao --help` for
available commands.

### Run tests

```bash
cd backend
go test ./...              # all tests
go test -race ./...        # with race detection
go test -v ./internal/cli/ # a specific package
```

### Lint

```bash
npm run lint
```

### Code generation

Create new SQLite migrations from the repository root:

```bash
npm run migration:create -- add_reports
```

The command creates a Goose SQL template with a UTC `YYYYMMDDHHMMSSsss` ID.
Fill in its SQL and append the generated ID and filename to `shippedMigrations`
in `backend/internal/storage/sqlite/migrate_burned_versions_test.go`.
Keep existing migration IDs, filenames, and SQL unchanged.

```bash
# Regenerate sqlc code after editing queries or schema
npm run sqlc

# Regenerate OpenAPI spec and frontend TypeScript types
npm run api
```

## Desktop app

[frontend/README.md](../frontend/README.md) covers setup, previews with sample data, running the real app, checks, building and common problems. To start:

```bash
cd frontend
npm run dev:warm
npm --prefix ../packages/product-ui ci
npm run web:preview
```

## Mobile companion app

The Expo app lives in `packages/mobile/`. Its
[README](../packages/mobile/README.md) covers prerequisites, turning on Connect
Mobile on the desktop, building the dev client for a device or simulator,
pairing, over-the-air updates, and store releases.

## Running end-to-end

Start the desktop app with `npm run dev` from `frontend/`. It starts its own daemon.

For CLI-only usage, open two terminals:

**Terminal 1: start the daemon.**

```bash
cd backend
go run ./cmd/ao daemon
```

**Terminal 2: interact while the daemon is running.**

```bash
cd backend
go run ./cmd/ao status
go run ./cmd/ao --help
```

## Testing tips

- Backend tests use `httptest.Server` and injected fakes. They don't need a running daemon.
- Run the narrowest test first, such as `go test ./internal/cli/`, then the full suite.
- After you change API types, run `npm run api` from the root.
- Playwright tests run the web renderer, not the full Electron app.

## Troubleshooting

### Backend build / test failures

| Symptom                              | Likely cause                               | Fix                                                                                                                                                                                                                                                                               |
| ------------------------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `go: go.mod requires go >= 1.27`     | Wrong Go version                           | `go version`; install Go 1.27.5+ from [go.dev](https://go.dev/dl/)                                                                                                                                                                                                                                    |
| `sqlc generate` produces errors      | Query SQL syntax or schema migration issue | Check `backend/internal/storage/sqlite/queries/` for SQL syntax, placeholder counts, and referenced columns/tables; if you changed the schema, add a new migration in `backend/internal/storage/sqlite/migrations/` instead of editing an existing one, then rerun `npm run sqlc` |
| `openapi.yaml` is stale              | Changed DTOs without regenerating          | Run `npm run api` from repo root                                                                                                                                                                                                                                                  |
| `golangci-lint` failures             | Linter version mismatch                    | Install v2.14.0 or use `npm run lint` from root                                                                                                                                                                                                                                   |
| Tests fail with "connection refused" | Test tries real daemon                     | Tests should use `httptest`; check for `go test ./...` without a live daemon                                                                                                                                                                                                      |

### Desktop app failures

See [When something breaks](../frontend/README.md#when-something-breaks).

### Code generation drift

If CI fails on the storage drift step of `codegen-drift`, run the pinned generator from the repository root
and commit the generated storage changes together with their SQL/config source:

```bash
npm run sqlc
git diff --exit-code -- backend/internal/storage/sqlite/gen
```

The diff check should pass after committing the regenerated files. Do not edit
`gen/` by hand or use a different sqlc version; the version in `package.json` is
authoritative. Review any unexpected query or generated type changes before
committing. The storage tests also check that the config is valid YAML and keeps
the boolean override for `app_settings.cloud_offering`.

If CI fails on the schema.ts drift step of `codegen-drift`, the OpenAPI-generated files are out of sync with source. Regenerate them locally and commit the updated files:

```bash
npm run api
```

If regeneration introduces unexpected diffs beyond your changes, check that your local tool versions match CI (Go 1.27.5+, Node 24, npm 10+).

## OpenAPI spec and generated types

The API is defined in Go controller DTOs and operation registrations. Edit
these source files, then regenerate:

```bash
npm run api
```

The generated artifacts are:

- `backend/internal/httpd/apispec/openapi.yaml`
- `frontend/src/api/schema.ts`

Both must be committed together with the Go changes. CI verifies they are
in sync.
