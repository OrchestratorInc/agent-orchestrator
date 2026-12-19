# AGENTS.md

Operational guidance for coding agents working in this repository. Keep changes small, match the current rewrite architecture, and prefer the documented daemon/API boundaries over behavior from the old TypeScript implementation.

Follow [CONTRIBUTING.md](CONTRIBUTING.md) before choosing an issue or starting work.

## Repo layout

- `backend/`: Go rewrite of Agent Orchestrator with the Cobra `ao` CLI, loopback HTTP daemon, services, SQLite storage, lifecycle/reaper, runtime/workspace/agent/tracker adapters, terminal mux, and tests.
- `frontend/`: Electron + React supervisor wired to the daemon through the generated typed client. Treat it as a thin supervisor/UI surface; do not move daemon logic into it.
- `docs/`: Current architecture and status notes. Start here before changing lifecycle, CLI, agents, storage, or daemon behavior.
- `test/`: External smoke/e2e assets, including the CLI fresh-install container check.
- `contracts/cloud/` and `packages/cloud-client/`: the AO Cloud API contract and its typed client. The AO Cloud control plane is not in this repository: it lives in the private `OrchestratorInc/ao-control-plane`, and code here reaches it only through this contract (`scripts/check-public-boundary.sh` enforces it).
- `.github/workflows/`: CI definitions. Mirror these commands locally when possible.

## Commands

From the repo root unless noted:

```bash
npm run lint                         # backend go test ./... + golangci-lint v2.14.0
npm run frontend:typecheck           # frontend TypeScript check
npm run sqlc                         # regenerate backend/internal/storage/sqlite/gen from queries/schema
npm run api                          # regenerate OpenAPI spec + frontend TS types (see API contract changes below)
npx @redwoodjs/agent-ci run --all    # local workflow validation; requires Docker socket
```

Backend-specific checks:

```bash
cd backend
go build ./...
go test ./...
go test -race ./...
go vet ./...
go run ./cmd/ao start
```

Frontend-specific checks:

```bash
cd frontend
npm run typecheck
npm run build
```

When showing or demoing frontend changes, run `ao preview [url]` from inside the session so the change renders in the desktop browser panel (the inspector rail's Browser tab); do not just describe it.

### Desktop lab (running the real Electron app for UI review)

To run, show, or check the desktop app, follow `.agents/skills/ao-desktop-dev/SKILL.md` by default: `npm run dev:warm`, then a launch with per-checkout isolated data and port, ready in about 30 s from a fresh worktree. For visual verification that needs the real app rather than `ao preview` or `dev:web`, run the checkout in an isolated worktree against scratch data. Never use the invoking working tree (it may hold unrelated uncommitted work) and never touch the user's real `~/.ao` data.

```bash
git worktree add /tmp/ao-lab <branch>   # the PR branch under review
cd /tmp/ao-lab/frontend
npm run dev:warm                        # real install + predev outputs, cloned from caches when possible (see below)
AO_DATA_DIR=/tmp/ao-lab-data ./node_modules/.bin/electron-forge start
```

- **Run a real `npm ci`.** Symlinking another checkout's `node_modules` makes React resolve from two physical paths and shares the Vite optimizer cache across checkouts: the symptom is a black window with `Invalid hook call` / `useSyncExternalStore` errors in the renderer console. It also writes `.vite/deps` output into the other checkout's tree.
- **`npm run dev:warm` makes a fresh checkout launchable in seconds.** It never symlinks. When an earlier checkout ran a real `npm ci` with a byte-identical `package-lock.json` (same Node, npm, platform), it clones that install into `frontend/node_modules` (APFS `clonefile` on macOS, `cp --reflink=auto` on Linux; Windows always runs `npm ci`). Otherwise it runs `npm ci` and stores a copy-on-write clone of the result in `~/.ao/warm` (`AO_WARM_DIR`) for the next checkout. The stored install is captured straight after `npm ci` and never modified, so it holds no `.vite` optimizer cache and no Electron-rebuilt `better-sqlite3`. Each checkout still builds those on its first `electron-forge start`. It then runs the predev steps (below). It writes only git-ignored paths, fails if `git status` changes, and leaves an existing `node_modules` it did not install alone while it still matches `package-lock.json` (`--replace` swaps it anyway). Flags: `--dry-run`, `--worktree <path>`, `--skip-prepare`, `--reuse-daemon <ao binary>`.
- **`predev` (`scripts/dev-prepare.mjs`) caches its outputs by input hash.** The dev daemon, browser extension, wake and dictation helpers, agent-browser runtime and ACP runtime are each keyed by their real inputs: tracked and untracked source files, lockfiles, Go/Swift toolchain and Go env, `VITE_*` env, platform and arch. A step whose output was built from the same key is skipped. A key another checkout already built is cloned from `~/.ao/build-cache/outputs` (`AO_BUILD_CACHE_DIR`). Only new keys build, in parallel. `AO_DEV_BUILD_CACHE=0` runs the original build scripts in order with no cache. Before building, `predev` compares `node_modules` with `package-lock.json` and refreshes it through `dev:warm` when a merge added, bumped or removed a package. A daemon served from the cache reports the commit and date of the build that produced it in `ao version`. `AO_DEV_DAEMON_REUSE=<path to ao>` copies an existing binary instead of building the daemon. It is off by default; use it only when you know the backend is unchanged.
- **Warm every new session automatically.** In the project's Settings → Scripts → Setup, add the step `cd frontend && (npm run dev:warm || echo "dev:warm failed; run npm ci in frontend/")`. Setup steps run in the new worktree, and a failing step blocks the session start, hence the fallback `echo`.
- **Isolate data with `AO_DATA_DIR`.** The lab starts with an empty board; create throwaway sessions inside it to exercise list/detail flows. The Electron `userData` dir already defaults to a dev path, not the production one.
- **Diagnose with `ELECTRON_ENABLE_LOGGING=1`.** Renderer console errors (the cause of most blank windows) land in the launcher's stdout.
- **Killing the forge wrapper is not enough.** The Electron main process cmdline is just `Electron .`, so `pkill -f electron-forge` leaves the app running and the next launch exits silently. Kill the `Electron.app/.../MacOS/Electron` main process explicitly before relaunching.
- A missing-dependency warning for a lazily imported module (for example `mermaid`, which is dynamically imported on first use) does not blank the window; treat it as informational.

## Where to look first

- `README.md`: Current run/config/test quickstart.
- `docs/README.md`: Docs index.
- `docs/documentation-map.md`: Which artifacts are the machine-readable contract layer (`openapi.yaml`, `AGENTS.md`, `skills/`, sqlc `gen/`), what each is source of truth for, and how CI keeps them from drifting.
- `docs/architecture.md`: Backend mental model, package layout, lifecycle/session/service boundaries, and load-bearing rules.
- `docs/STATUS.md`: What is shipped on `main` today and what is still in flight.
- `docs/cli/README.md`: Intended CLI shape, a thin Cobra client over daemon HTTP with no direct storage/runtime access.
- `CLAUDE.md`: Compatibility pointer for Claude Code. It directs agents back to `AGENTS.md`.

For code entry points:

- CLI commands: `backend/internal/cli/*.go`; follow nearby command/test patterns before adding a new style.
- HTTP controllers and DTOs: `backend/internal/httpd/controllers/`.
- Service read/write boundaries: `backend/internal/service/`.
- Domain vocabulary: `backend/internal/domain/`.
- Port contracts: `backend/internal/ports/`.
- SQLite queries/migrations/store: `backend/internal/storage/sqlite/`.
- Generated sqlc code: `backend/internal/storage/sqlite/gen/`.

## Distribution

- The **desktop app** (GitHub Releases) is the canonical, auto-updating install path. Point users there first.
- **npm still works but is no longer recommended.** `0.10.3` is the final version published to npm; the `@aoagents/ao` package is frozen and will not receive further updates. It remains a legacy on-ramp for users who already have `ao` on their PATH, where `ao start` fetches and opens the desktop build. Do not add features, docs, or flows that treat npm as the intended way to install AO.
- **Exactly one publisher.** Only the designated release conductor runs a real publish, on any channel. Divergent artifacts from multiple publishers made the 28-29 Jul macOS incident unreadable. Use the fork dev loop for test builds. Full rule and rationale: `frontend/docs/desktop-release.md`, "Hard rule: exactly one publisher".
- **Verify macOS artifacts with `frontend/scripts/verify-mac-artifact.sh`, never by hand.** It extracts with `ditto -x -k` and runs `codesign --verify --deep --strict`, `spctl -a -vv -t exec`, `xcrun stapler validate`. Plain `unzip` breaks the seal and yields a convincing false failure; `spctl` without `-vv` prints nothing at all on success.
- **macOS ships both a `.zip` and a `.dmg`.** The dmg is first install only. The zip and `latest-mac.yml` must keep publishing forever: electron-updater cannot install an update from a dmg. macOS differential updates are permanently disabled (full download only); see issues #3151 and #3267.

## Coding conventions

- Keep every change surgical and directly tied to the task. Avoid drive-by cleanup, broad renames, formatting churn, speculative abstractions, and architectural refactors unless the task explicitly asks for them.
- Do not add code comments. Use clear names and simple code instead. Add a comment only when it is essential (a constraint or workaround the code cannot show) or a linter or tool requires it (`//go:` directives, sqlc `-- name:`, `// @vitest-environment`), and keep it to one short line.
- Follow existing Go package boundaries. CLI code should call daemon HTTP routes through shared CLI client helpers; it should not open SQLite, spawn runtimes, or call adapters directly.
- Keep Cobra commands in the relevant command file; when a command's tests clear the testing policy keep bar below, table-test them in the style of `backend/internal/cli/*_test.go`.
- Mirror existing response/request DTOs in the CLI instead of importing HTTP controller packages into CLI code, unless the package already establishes that dependency.
- Return usage errors as `usageError` so CLI misuse exits 2; runtime/daemon failures should exit 1. Four other codes exist so an agent can branch on them: 3 for an unknown catalog action (`ao call`), 4 when a grant or an agent token refuses the call, 5 when a waited session asks for an answer, and 124 when a wait times out.
- Preserve API error envelopes and request IDs when surfacing daemon errors.
- Use `context.Context` as the first argument for functions that do I/O or blocking work.
- Do not add abstractions for one-off use cases. Add helpers only when they remove duplication across real call sites.

## Testing policy (fix proof vs. permanent CI tests)

Every bug fix or behavior change still needs verification proof in the PR (`## Testing` and `## Before / After` — a repro command, temporary test, API/daemon output, or before/after screenshot/recording). That proof does **not** automatically belong in CI forever.

Commit a new permanent CI test (or add cases to an existing suite) only when **both** hold:

1. **Catches a real gap:** It protects against a realistic regression that existing checks (Go compiler, `tsc`, `golangci-lint`, existing unit tests, or E2E suites) do not already catch.
2. **Clears the consequence bar:** The regression would warrant a hotfix or hits a high-consequence area — security/auth/origin boundaries, data loss or corruption (dirty worktrees, SQLite migrations/pragmas, auto-updater), concurrency/races (`-race`), core orchestration/protocol state machines, or a primary user journey.

Default to **`Tests kept: none`** when verification proof is enough:

- **Do not commit permanent tests for** cosmetic UI/CSS/copy polish, narrow one-off layout tweaks, type-guaranteed invariants, mock-mirror tests that only assert mock call counts, or redundant table rows that exercise the same branch.
- **Avoid one-test file sprawl:** Extend an existing test file when a test clears the keep bar instead of creating a new `*_test.go` or `*.test.ts(x)` file. In Vitest, every file pays environment/setup/import boot overhead; add `// @vitest-environment node` at the top of any pure-logic `.test.ts` file that does not touch the DOM.
- **Prefer real boundaries over heavy mocks:** For multi-step backend flows, prefer real-daemon tests in `backend/e2e/` over wiring fake runtime/workspace/store stubs. Do not add new tests for frozen historical SQLite migrations beyond current-schema and upgrade invariants.
- **CI visibility:** The `changes` job runs `scripts/ci-test-delta.mjs` on PRs to report net test files, lines, and cases so reviewers can apply this keep bar.

## Hard rules and boundaries

- **UI follows `DESIGN.md`. These parts are hard rules, not taste, and CI fails on the first four and on dialog composition** (`frontend/src/renderer/design-system-guard.test.ts`; see `DESIGN.md` "Hard rules, checked by CI"):
  - **Text strength:** only `text-foreground`, `text-muted-foreground` or `text-passive`. Never an opacity step (`text-muted-foreground/60`), and never `opacity-*` on a label or icon; `opacity-*` is for disabled, pending and dragging states only.
  - **Type size:** `text-caption` (11), `text-xs`/`text-label` (12), `text-control` (13), `text-sm`/`text-body` (14); titles `text-subtitle` (16), `text-heading-sm` (18), `text-heading` (22). Never `text-[Npx]`, a half-step, or a new font-size token.
  - **Icon size:** `size-icon-xs` (12), `size-icon-sm` (14, the default for rows, menus and tabs), `size-icon-md` (16, icon buttons and the top bar), `size-icon-lg` (18). Never `size-4`, `h-3 w-3` or `size={16}` on an icon, and never `[&_svg]:size-4`.
  - **Corner radius:** `rounded-xs/sm/md/lg/full` or a named token; every control takes `--radius-control`, and a container's radius is its inner radius plus the gap between them. Never `rounded-[Npx]`.
  - **Dialogs:** every modal is `DialogContent` from `components/ui/dialog`; never a raw Radix dialog. `DialogContent` owns the frame, so pass only size and layout (no `bg-*`, `rounded-*`, `shadow-*`, edge colour); the glass New task dialog and the attachment viewer use `surface="glass"` / `"bare"`. Cancel is `<Button variant="secondary">` and never sits beside a ✕. A confirmation uses `ConfirmDialog`. No raw `<button>` inside a dialog.
  - **Colour:** semantic tokens only (`text-success`, `text-warning`, `text-caution`, `text-destructive`, `text-status-*`). Never a raw palette colour such as `text-orange-300`, in a class or a constant.
  - **Shell gaps** equal the window inset; the gap between the session panel and the inspector is half of it, and no other fraction is allowed.
  - **Build from `components/ui/*`** (`Button`, `Pressable`, the shared menu and select primitives). Do not restyle a control's colour, height, radius or hover through `className`.
  - **Existing code is not precedent.** Do not copy a class from a neighbouring component; take sizes from the tables in `DESIGN.md`. The decisions log at the end of `DESIGN.md` is history and quotes superseded values.
  - **Run `npm run lint:design` in `frontend/` after UI changes and fix what it reports.** Raw colours and classes that generate no CSS fail outright; off-scale values, restyled primitives, inline styles and dynamic classes may not grow in any file (`design-lint-baseline.json`). After fixing findings, lower the baseline with `npm run lint:design -- --update`.
  - **Orchestrator's lint rules (`frontend/oxlint-plugin-ao`) are errors:** no hover or press scale/translate, motion only from the duration and easing tokens, no gradients, no `uppercase`, no raw `<button>` outside `components/ui`, icons only from `@/components/app-icons`, no borrowed `buttonVariants`, and every `oxlint-disable` or `@ts-expect-error` says why after ` -- `. Never add a file to the legacy lists in `.oxlintrc.json`.
  - **When the guard fails, change the class.** Do not add an exception to the guard, invent a token, or respell the literal (`h-[13px] w-[13px]`, an inline `style`) to get past it.
- The daemon's **primary (loopback) listener** stays bound to `127.0.0.1` and unauthenticated. Do not change its bind host or add auth to it. The one exception is opt-in: a caller that presents an agent token (`Authorization: Bearer aoa_...`, set by `AO_TOKEN`) is held to that token's grant by `httpd/access_gate.go`. A caller that presents no token stays unlimited, and no route may come to need a token.
- The daemon MAY run a **second, opt-in LAN listener** (the "Connect Mobile" feature) that binds `0.0.0.0` **only while explicitly enabled**, **only** behind the bearer-password `authMiddleware`, serving the app API but never the loopback-gated control routes (`/shutdown`, internal telemetry control, mobile control). Authenticated `GET /api/v1/telemetry/identity` is an app API route available to a paired phone; it returns the Cloud user ID and GitHub login when present, but no email. **Exactly two routes are exempt from `authMiddleware`.** `GET /api/v1/identity` returns an opaque host id and the mobile contract version so a phone can confirm which machine answered before presenting a credential. See `docs/adr/0003-unauthenticated-identity-probe.md`. That exemption is an exact path, `GET` only, and checked ahead of the lockout. `POST /hooks/{key}` starts a "when called" automation and is checked by that automation's own random key and optional signature; it is one path segment, `POST` only. See `docs/adr/0007-unauthenticated-automation-hook.md`. Any further unauthenticated route needs its own ADR. The direct LAN listener is plaintext for trusted home networks. See `docs/adr/0001-lan-listener-for-mobile.md` and `CONTEXT.md` for the original decision. Current managed cloudflared and Tailscale TLS endpoints wrap this authenticated mobile path; they do not authorize exposing the primary listener or adding an unauthenticated route. See `frontend/src/docs/content/configuration/remote-access.mdx` for current pairing behavior. Do not add any other network-facing bind. Computer use reaches the LAN listener only through the authenticated `/api/v1/remote-computer-use` routes, which accept only a paired device's token and refuse every call until that device's row is on in Settings > Computer use agents > Other computers; the settings themselves stay loopback-only. The authenticated `/api/v1/lend` WebSocket lets another computer's desktop serve this computer's browser and computer-use steps; it refuses agent tokens. See `docs/adr/0009-lend-browser-and-screen.md`.
- Offline exception: `ao triage` reads bounded diagnostics and resolves/launches a coding agent directly so reporting works with the daemon down. It never starts the daemon or opens SQLite.
- The CLI is a thin client. Do not port old in-process TypeScript CLI behavior that bypasses daemon HTTP routes.
- Do not store derived/display session status. Status is derived from durable facts (`activity_state`, `is_terminated`, PR/check/comment facts) at service read time.
- Do not treat failed/unknown runtime probes as proof a session is dead.
- Do not force-delete dirty registered worktrees.
- Do not modify already-merged SQLite migrations. Add a new migration instead.
- Create new SQLite migrations with `npm run migration:create -- <snake_case_name>` (UTC `YYYYMMDDHHMMSSsss` IDs); append the generated ID and filename to `shippedMigrations` in `migrate_burned_versions_test.go`.
- Do not hand-edit `backend/internal/storage/sqlite/gen/*`; change `backend/internal/storage/sqlite/queries/*` or migrations and run `npm run sqlc`.
- SQLite change events come from DB triggers into `change_log`; do not add parallel manual CDC emission from store methods unless the architecture changes explicitly.
- Keep generated OpenAPI/API DTO drift in mind: controller response shapes live in `backend/internal/httpd/controllers/dto.go` and tests may assert CLI/HTTP wire compatibility.
- Do not add network calls to tests unless the package already has an integration/e2e pattern for them. Prefer `httptest`, fakes, and injected dependencies.
- Do not commit local run state, daemon data, temporary worktrees, build outputs, or credentials.
- All AO-owned app state lives under `~/.ao` only. The daemon's data dir, `running.json`, worktrees, and the Electron supervisor's `userData` (Chromium cache, cookies, local/session storage, crash dumps) must resolve under `~/.ao` (overridable via `AO_DATA_DIR`/`AO_RUN_FILE`). Never write to or otherwise use `~/Library/Application Support` or any other OS default app-data location for AO state. The sole read exception is an explicit, user-initiated browser-profile import: it may read only validated, known source-browser profile files, must never write to the source profile, must keep source paths out of the renderer, and must place every snapshot, staging file, and imported result under `~/.ao`. Session import may also read Conductor's `~/Library/Application Support/com.conductor.app/conductor.db`, opened with SQLite `mode=ro` and never written or checkpointed. One write exception is Chrome mode's native-messaging host manifest (`dev.ao.browser_bridge.json`): Chrome only discovers native hosts in its own `NativeMessagingHosts` directory (the registry on Windows), so `ao browser chrome setup` writes that one pointer file there, only on the user's explicit setup, and `remove` deletes it. It must point at a host wrapper under `~/.ao` and hold no AO state; the wrapper, endpoint file, and unpacked extension all live under `~/.ao`. The other write exception is the user service definition that `ao service install` writes (`~/Library/LaunchAgents/dev.agent-orchestrator.serve*.plist` on macOS, `${XDG_CONFIG_HOME:-~/.config}/systemd/user/agent-orchestrator-serve*.service` on Linux): launchd and systemd only read services from there, it is written only on the user's explicit `install`, `uninstall` removes it, and it holds no AO state, only the command line and environment for `ao serve --foreground`. The CLI installer (`scripts/install.sh`) writes one more file outside `~/.ao`: the `~/.local/bin/ao` launcher (or `$AO_INSTALL_BIN_DIR/ao`), a three-line script that runs `~/.ao/host/current/resources/daemon/ao`. It holds no AO state and is written only when the user runs the installer. It replaces only its own launcher or a symlink to that exact target (the one `setup-self-hosted.sh` makes), never another `ao`, and is removed by deleting it. The Linux link handler is the last write exception: an AppImage writes `${XDG_DATA_HOME:-~/.local/share}/applications/agent-orchestrator-ao-app.desktop` and runs `xdg-mime default` for `x-scheme-handler/ao-app` and `x-scheme-handler/ao`, which records the default in `${XDG_CONFIG_HOME:-~/.config}/mimeapps.list`. xdg-open finds URL handlers only in desktop entries under `XDG_DATA_HOME`/`XDG_DATA_DIRS`, and an AppImage installs none. The entry holds no AO state, only `Exec` (the .AppImage file) and `MimeType` (mode 0644, as both writers set it). It is written when a packaged AppImage starts and the entry is missing or names another path, and by `ao start` for an AppImage; deb/rpm builds never write it, since their package installs a system desktop file, and neither writes one for a path holding `%` (GLib would ignore the entry). The app removes its entry on start once the file it names is gone (a deleted AppImage, a removed package); otherwise delete the file, and `xdg-mime default <other>.desktop x-scheme-handler/ao-app` moves the default. `main.ts` pins Electron's `userData` to `~/.ao/electron`; do not remove that override or rely on Electron's default path.

## API contract changes

The daemon API is code-first. The OpenAPI spec and frontend TypeScript types are generated artifacts. Edit the source, then regenerate.

**Source files to edit:**

- `backend/internal/httpd/controllers/dto.go`: request/response shapes.
- `backend/internal/httpd/apispec/specgen/build.go`: operation registry. Add a `schemaNames` entry for any new named type.

**Regenerate after editing:**

```bash
npm run api          # runs api:spec then api:ts in sequence
```

This is equivalent to running:

```bash
npm run api:spec     # cd backend && go generate ./internal/httpd/apispec/...
npm run api:ts       # npx openapi-typescript@7.4.4 backend/internal/httpd/apispec/openapi.yaml -o frontend/src/api/schema.ts
```

**Verify:**

```bash
cd backend && go test ./internal/httpd/...    # spec drift + route/spec parity tests (does not cover schema.ts; the codegen-drift CI job checks it)
```

Commit `openapi.yaml` and `frontend/src/api/schema.ts` together with the Go changes. CI will regenerate both files and fail if the committed versions are out of date. The CLI hand-mirrored DTOs remain a deliberate manual boundary and are not generated.

## Docs and orchestrator.inc pages

Two places tell users what Orchestrator does, and both must match what this repo ships:

- **Docs**, https://docs.orchestrator.inc: source in this repo under `frontend/src/docs/content/`. Update it in the same PR.
- **Marketing site**, https://orchestrator.inc: a separate private repository, `OrchestratorInc/ao-landing`. Nothing updates it automatically.

When a PR adds, changes or removes something a user can see or rely on (a feature, command, setting, supported agent, platform, install step, integration, limit or default), check every row below that it touches, on both sides. Removed and renamed features count: delete or reword the claim, don't leave it.

### Docs pages (this repo, `frontend/src/docs/content/`)

| If the change touches                                     | Update                                                                                                               |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Install, platforms, first run                             | `installation.mdx`, `platforms.mdx`, `quickstart.mdx`, and their `.ja` and `.zh-CN` versions                         |
| `ao` CLI commands or flags                                | `cli.mdx`, plus the command page under `backend/internal/skillassets/using-ao/commands/`                             |
| Config files, projects, lifecycle                         | `configuration/`                                                                                                     |
| Mobile app, remote access, pairing, tunnel, Tailscale     | `configuration/remote-access.mdx`                                                                                    |
| Cloud, plans, bring-your-own compute                      | `guides/cloud.mdx`, `guides/byo-compute.mdx`                                                                         |
| Supported agents, per-role agents                         | `agent-setup.mdx`, `guides/agent-setup.mdx`, `guides/per-role-agents.mdx`, `plugins/agents/`                         |
| Trackers, SCM, notifiers, runtimes, terminals, workspaces | the matching folder under `plugins/`                                                                                 |
| Reactions, CI recovery, review loop                       | `guides/reactions.mdx`, `guides/ci-recovery.mdx`, `guides/review-loop.mdx`, `configuration/lifecycle-automation.mdx` |
| Session import, migration from other tools                | `guides/import-sessions.mdx`, `guides/migrate-from-*.mdx`, `migration.mdx`                                           |
| Desktop app screens, session forks, multi-project         | `dashboard.mdx`, `guides/session-forks.mdx`, `guides/multi-project.mdx`                                              |
| Errors and known issues                                   | `troubleshooting.mdx`, `faq.mdx`                                                                                     |

### orchestrator.inc pages (`OrchestratorInc/ao-landing`)

| If the change touches                                                                   | Pages                                                                                        | Where the copy lives in ao-landing                                                                                                       |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| A headline or shipped feature, or one moving from nightly to stable                     | Home hero, features and fleet sections; `llms.txt`, `llms-full.txt`, `index.md`, `agents.md` | `src/lib/product.ts` (feeds all of these), `src/app/components/{HeroSection,FeaturesSection,FleetSection}/`                              |
| Supported agents, platforms, app store links, taglines                                  | Header, hero, footer and metadata on every page                                              | `packages/shared/src/constants.ts`                                                                                                       |
| Anything the home FAQ answers                                                           | Home FAQ                                                                                     | `src/app/components/FAQSection/constants.ts`                                                                                             |
| Plans, prices, limits, devices, cloud agents, billing                                   | Home pricing, `/upgrade`, `/refunds`                                                         | `src/lib/pricing.ts`, `src/lib/pricing-messages.ts`, `src/app/components/PricingSection/constants.ts`, `src/app/[lang]/refunds/page.tsx` |
| Mobile app, Connect Mobile, pairing, remote access (LAN, tunnel, Tailscale), keep-awake | `/mobile`                                                                                    | `src/lib/mobile.ts`                                                                                                                      |
| Install, versions, release assets                                                       | `/download`, `/install.md`                                                                   | `src/lib/install.ts`, `src/lib/releases.ts`, `src/app/[lang]/download/page.tsx`                                                          |
| Session or settings import from another tool                                            | `/migrate/*` and its `.md` twin                                                              | `src/lib/migrate-*.ts`, `src/app/[lang]/migrate/`                                                                                        |
| Anything a comparison page states about Orchestrator                                    | `/compare` and every `/compare/<slug>`                                                       | `content/compare/*.mdx`                                                                                                                  |
| Team, admin, SSO, policy or audit features                                              | `/enterprise`                                                                                | `src/app/[lang]/enterprise/page.tsx`                                                                                                     |
| Data the apps collect or send, telemetry, accounts                                      | `/privacy`                                                                                   | `src/app/[lang]/privacy/page.tsx`                                                                                                        |
| Share links, sign-in or billing return URLs, deep links                                 | `/s`, `/open/session`, `/app/auth/return`, `/billing/return`                                 | `src/lib/session-share.ts`, `src/lib/app-auth-return.ts`, `src/lib/billing-return.ts`                                                    |
| Help and contact routes                                                                 | `/support`                                                                                   | `src/app/[lang]/support/page.tsx`                                                                                                        |

`/changelog` is drafted weekly from merged PRs by ao-landing's own workflow, so it needs no manual change. Blog, hackathon, testimonial, waitlist and spawn pages hold no product facts.

### New pages

If a change is big enough that no existing page covers it (a new platform, a new integration, a new way to migrate), propose a new page: a docs page under `frontend/src/docs/content/` (add it to the folder's `meta.json`), or a site page, named like the existing ones (`/mobile`, `/migrate/<tool>`). Add docs pages in this PR. Describe a proposed site page in the tag comment below.

### Rules

- Describe what shipped, not what is planned. A change that reaches only nightly builds says "in nightly" on both sides, and the claim is updated again when it reaches a stable release.
- With access to ao-landing, open a companion PR there. Its CI fails unless every changed string is translated into all locales (`npm run check:i18n`), and `npm run build` with `npm run test:static-facts` passes.
- **Tag the maintainers once.** Whenever Site impact isn't `none`, post one PR comment that tags @somewherelostt and @illegalcall and lists everything in one place: each docs page updated in this PR, each site page that needs a change with the fact that changed and the suggested new wording, any new page you propose, and the companion ao-landing PR if you opened one. One comment for the whole PR, not one per page; edit it if the PR changes.
- Fill in **Site impact** in the PR description with the same list, or `none` when no user-facing fact changes.

## PR hygiene

- When creating or updating a PR, follow `.agents/skills/pr-description/SKILL.md` so the published description starts with verified category change counts and shows before-and-after evidence, with screenshots or recordings for UI changes.

- Before creating or handing over a PR, run all CI validation jobs locally using the workflow commands, pinned runtimes, and CI environment (including complete suites, not only focused tests). Fix failures and rerun the affected full suites before sharing the PR. A local pass is not a guarantee: verify the remote checks too. If a job cannot run locally (for example, an unavailable native OS runner, Docker, or required credentials), explicitly report the exact gap and verify that job in CI; never label it locally passed. Do not execute publishing or production deployment as a validation step.

- Branch from `main` unless explicitly continuing an existing PR.
- Keep one issue per PR. If asked for separate work, create a separate branch and PR.
- Use conventional commit messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Explain intentional omissions in the PR body, especially when the TypeScript original had more behavior than the Go rewrite domain currently supports.
- Run the narrowest relevant tests first, then the repo/CI commands that match the touched area.
