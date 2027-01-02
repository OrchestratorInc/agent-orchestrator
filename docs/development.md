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

From the repository root, `node scripts/verify-go.mjs` (macOS and Linux) runs race tests, vet, gofmt and lint together for the packages with uncommitted changes, with the flags CI uses. `--push` runs everything CI's Go jobs would run for the branch on Linux; `--help` lists the other modes. It keeps test timings, a SQLite template and the linter in `~/.ao/dev/verify-go`, which is safe to delete.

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

## Frontend

### Install dependencies

```bash
cd frontend
npm ci                 # or: npm run dev:warm
npm --prefix ../packages/product-ui ci   # needed by typecheck and tests
```

`npm run dev:warm` makes a fresh checkout launchable quickly:

- **Install.** When another checkout already ran `npm ci` with the same
  `package-lock.json`, Node, npm and platform, it clones that install
  copy-on-write. Otherwise it runs `npm ci` and keeps a clone in `~/.ao/warm`
  (`AO_WARM_DIR`). Windows always runs `npm ci`. It writes only git-ignored
  paths and keeps an existing `node_modules` that still matches the lockfile.
- **Build steps.** It then runs `predev` (`frontend/scripts/dev-prepare.mjs`),
  which skips each step whose inputs are unchanged and clones outputs that
  another checkout built from `~/.ao/build-cache/outputs`
  (`AO_BUILD_CACHE_DIR`). `AO_DEV_BUILD_CACHE=0` turns the cache off.
- **Flags.** `--dry-run`, `--worktree <path>`, `--skip-prepare`, `--replace`
  (swap an existing `node_modules`), and `--reuse-daemon <ao binary>`, for when
  you know the backend is unchanged.

To warm every new AO session, add this step in the project's Settings → Scripts →
Setup. The `echo` matters, because a failing step blocks the session start:

```bash
cd frontend && (npm run dev:warm || echo "dev:warm failed; run npm ci in frontend/")
```

Never symlink another checkout's `node_modules`: React then resolves from two
paths, and the window stays black with `Invalid hook call` errors. For a blank
window, start with `ELECTRON_ENABLE_LOGGING=1` to see renderer errors in the
terminal.

### Run in development mode

```bash
cd frontend
npm run web:capture -- --route /projects/ao-demo --out /tmp/board.png   # Headless screenshot (default for UI captures)
npm run web:capture -- --route /projects/ao-demo --gif /tmp/flow.gif --click 'text=Resolve reviewer feedback' --pause 800
npm run web:capture -- --sample v2 --out /tmp/bot.png   # Orchestrator V2 bot chat at /orchestrators/web-app
npm run web:preview    # Interactive web preview on a free port (Rosé Pine dark + sample bridge)
npm run web:preview -- --stop   # Stop this worktree's preview server and captures
npm run dev:web        # Bare Vite renderer dev server (no preview bridge)
npm run dev            # Full Electron dev app + daemon (only when Electron/native/daemon behavior is needed)
AO_DEV_SKIP_INTRO=1 npm run dev   # Same, without onboarding, tips and offers; leave it out to work on those
```

`web:capture` and `web:preview` strip inherited `AO_*` env vars, pick a free loopback port, disable macOS translucency so headless screenshots have a solid background, apply the Rosé Pine dark theme at a fixed `1440x900` viewport, and answer read-only `/api/v1/*` routes from in-memory fixtures (refusing mutating requests with `405`). Pass `--daemon http://127.0.0.1:<port>` to load a frozen, read-only `GET` snapshot from an isolated dev daemon (port `3001` and non-loopback hosts are refused so real user data is never touched). Use `web:capture --url http://127.0.0.1:<port>` to reuse a running `web:preview` server across captures.

Each run records its PID and port in `frontend/.web-preview/` (gitignored). A second `web:preview` in the same worktree reuses the running server, and fails with a hint if you asked for a different port, `--daemon`, `--sample`, theme or style. `npm run web:preview -- --stop` (or `npm run web:capture -- --stop`) stops only the server and captures recorded for this worktree: it checks that each PID is still Node running this worktree's `frontend/scripts/web-capture.mjs` before signalling it, and deletes records whose process is gone. On Windows it cannot read another process's working directory, so it leaves recorded previews running and exits 1; stop those with Ctrl+C in their terminal. Never stop a preview with `pkill`, `killall` or `kill` by name or port; other worktrees run the same command.

Bare `dev:web` answers `/api` and `/mux` with a 502 instead of reaching a daemon.
`AO_DEV_API_TARGET` forwards them to one, for example
`AO_DEV_API_TARGET=http://127.0.0.1:3002 npm run dev:web`. This does not let
the browser renderer use that daemon: its same-origin requests carry
`Sec-Fetch-Site`, and the daemon refuses them with `403 ORIGIN_FORBIDDEN`. Only
tools that call the dev server's `/api` without browser headers (scripts,
Node `fetch`) get through, and they reach that daemon's data, so use a dev or
isolated daemon. To test Electron main/preload/IPC, native window chrome,
`WebContentsView` browser composition, live PTY terminals, or mutating
daemon flows, launch the desktop app (see `.agents/skills/ao-desktop-dev/SKILL.md`).

`--sample v2` (for `web:capture` or `web:preview`) switches the sample data to
Orchestrator V2: two bots, Atlas (`/orchestrators/web-app`) and Nova
(`/orchestrators/docs-site`), with one Atlas worker in each worker-card state,
unread and time rows, and a bot chat with a live working turn. It clears a
stored legacy-sidebar setting, even in `web:preview`, so the V2 sidebar always
shows. The workspaces
live in `frontend/src/renderer/lib/mock-data.ts` (`mockV2Workspaces`) and the
chats in `frontend/scripts/web-preview-bridge.mjs`. It cannot be combined with
`--daemon` or `--url`; to capture against a running V2 preview, start
`web:preview -- --sample v2` and pass `--route` with `--url`.

### Build

```bash
cd frontend
npm run package        # Package for current platform
npm run make           # Create distributables when platform packaging deps are installed
```

On a fresh Linux machine, treat `npm run package` as the default local build
path. `npm run make` also needs Linux packaging tools that are not provided by a
minimal setup or by `nix develop` today:

- `rpm` / `rpmbuild` for the RPM target
- the usual distro packaging toolchain required by Electron Forge makers

CI installs `rpm` explicitly before running `npm run make`. Do the same locally
if you need Linux distributables, or skip `npm run make` on a fresh setup.

### Run tests

```bash
cd frontend
npm run test           # Vitest unit tests in a simulated renderer environment
npm run test:e2e       # Playwright browser-based renderer E2E tests
npx playwright show-report  # View Playwright report
```

### Typecheck

```bash
cd frontend
npm run typecheck
```

Or from repo root:

```bash
npm run frontend:typecheck
```

## Mobile companion app

The Expo app lives in `packages/mobile/`. Its
[README](../packages/mobile/README.md) covers prerequisites, turning on Connect
Mobile on the desktop, building the dev client for a device or simulator,
pairing, over-the-air updates, and store releases.

## Running end-to-end

1. Start the desktop app with `npm run dev` from `frontend/`.
2. The Electron main process starts and supervises the loopback daemon for you.
3. Use `npm run dev:web` only for renderer-only development; it does not launch Electron.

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

### Backend

- Backend tests use `httptest.Server` and injected fakes. They do not require a
  real daemon.
- Run the narrowest relevant test suite first (e.g. `go test ./internal/cli/`),
  then the full suite.

### Frontend

- Unit tests use Vitest and run in a simulated renderer environment.
- E2E tests use Playwright against the web renderer started by `npm run dev:web`;
  they do not launch the full Electron app.
- After changing API types, run `npm run api` from root to regenerate
  `frontend/src/api/schema.ts`.

## Troubleshooting

### Backend build / test failures

| Symptom                              | Likely cause                               | Fix                                                                                                                                                                                                                                                                               |
| ------------------------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `go: go.mod requires go >= 1.27`     | Wrong Go version                           | `go version`; install Go 1.27.5+ from [go.dev](https://go.dev/dl/)                                                                                                                                                                                                                                    |
| `sqlc generate` produces errors      | Query SQL syntax or schema migration issue | Check `backend/internal/storage/sqlite/queries/` for SQL syntax, placeholder counts, and referenced columns/tables; if you changed the schema, add a new migration in `backend/internal/storage/sqlite/migrations/` instead of editing an existing one, then rerun `npm run sqlc` |
| `openapi.yaml` is stale              | Changed DTOs without regenerating          | Run `npm run api` from repo root                                                                                                                                                                                                                                                  |
| `golangci-lint` failures             | Linter version mismatch                    | Install v2.14.0 or use `npm run lint` from root                                                                                                                                                                                                                                   |
| Tests fail with "connection refused" | Test tries real daemon                     | Tests should use `httptest`; check for `go test ./...` without a live daemon                                                                                                                                                                                                      |

### Frontend build / test failures

| Symptom                               | Likely cause            | Fix                                                          |
| ------------------------------------- | ----------------------- | ------------------------------------------------------------ |
| `npm run typecheck` has type errors   | API types out of sync   | Run `npm run api` from repo root to regenerate               |
| `npm run dev` fails on native modules | Missing build tools     | Install Python + C++ build tools for `node-gyp`              |
| `npm install` or `npm ci` fails       | Node.js version too old | `node --version`; must be 24+ (see prerequisites above) |
| Blank window or crash on Linux        | Broken GPU driver stack | Start with `AO_DISABLE_GPU=1` to skip hardware acceleration  |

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
