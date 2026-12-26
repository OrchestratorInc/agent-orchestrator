# AGENTS.md

Operating rules for coding agents in this repository. Keep changes small, match the current architecture, and use the documented daemon and API boundaries.

Read [CONTRIBUTING.md](CONTRIBUTING.md) before choosing an issue. Then read the guide for the directory you change:

| Area | Guide |
| --- | --- |
| `backend/` (Go daemon and `ao` CLI) | [backend/AGENTS.md](backend/AGENTS.md) |
| `frontend/` (Electron and React desktop app), `packages/product-ui/` | [frontend/AGENTS.md](frontend/AGENTS.md), and [DESIGN.md](DESIGN.md) for anything visible |
| `packages/mobile/` (Expo app) | [packages/mobile/AGENTS.md](packages/mobile/AGENTS.md) |

## Repo map

| Path | What it is |
| --- | --- |
| `backend/` | Go daemon and `ao` CLI: loopback HTTP API, services, SQLite, lifecycle, agent/runtime/workspace/SCM adapters. `backend/pkg/` is the public Go API that other modules import |
| `frontend/` | Electron and React desktop app. A thin UI over the daemon: keep daemon logic out of it |
| `frontend/src/docs/` | Source of the public manual, https://docs.orchestrator.inc (a separate npm package) |
| `packages/mobile/` | Expo iOS/Android app, a thin client of the daemon |
| `packages/product-ui/`, `packages/shared/` | Presentation code shared by desktop and web; plain TypeScript shared by desktop and mobile |
| `packages/cloud-client/`, `contracts/cloud/` | Typed client and API contract for AO Cloud. The control plane is private (`OrchestratorInc/ao-control-plane`); code here reaches it only through this contract, and `scripts/check-public-boundary.sh` enforces that |
| `packages/ao*` | Frozen npm packages (see Distribution) |
| `integrations/grok-bot/` | Grok Bot integration. Never edit or delete anything under its `published/` folder |
| `scripts/`, `.github/` | Installers, CI helpers and workflows |
| `test/` | Install, smoke and e2e fixtures that live outside the packages |
| `experiments/` | Prototypes that no product code uses |
| `docs/` | Architecture, status, harness notes and decision records. Start at [docs/README.md](docs/README.md) |

Where to look first: [docs/architecture.md](docs/architecture.md) for the backend model, [docs/backend-code-structure.md](docs/backend-code-structure.md) for where Go code belongs, [docs/STATUS.md](docs/STATUS.md) for what is shipped, [docs/cli/README.md](docs/cli/README.md) for the CLI, and [docs/documentation-map.md](docs/documentation-map.md) for which artifact wins when documents disagree.

## Verify a change

Run the narrowest check first, then the full one for each area you touched. `npm ci` in the repo root is needed once for `npm run api`.

| You changed | Fast check | Before the PR |
| --- | --- | --- |
| Go code | `cd backend && go test ./internal/<package>/` | `npm run lint` from the root: all Go tests, then golangci-lint v2.14.0. CI also runs `go vet` and `-race` |
| API request/response shapes | `npm run api`, then `cd backend && go test ./internal/httpd/...` | Commit the regenerated files |
| SQL queries or migrations | `npm run sqlc`, then `cd backend && go test ./internal/storage/sqlite/...` | Commit `gen/` |
| Desktop UI | `cd frontend && npx vitest run <test file>` and `npm run typecheck` | `npm test` and `npm run lint:design` in `frontend/` |
| `packages/product-ui/` | `npm run product-ui:check` from the root | Same |
| `packages/cloud-client/`, `contracts/cloud/` | `npm run cloud:check` from the root | Same |
| `packages/mobile/` | `cd packages/mobile && npm run typecheck && npm test` | Same |
| Public manual | `cd frontend/src/docs && npm test` | `npm run check:i18n` and `npm run build` there |
| Docs, `AGENTS.md`, `README.md` | `node scripts/check-doc-links.mjs` | Same |
| CI scripts | `node --test scripts/<name>.test.mjs` | Same |

- The desktop typecheck and tests need `npm ci` in **both** `frontend/` and `packages/product-ui/`; the first compiles the second from source.
- CI starts only the lanes your changed paths need (`scripts/ci-lanes.mjs`). Use `ci-ok` when checking the overall result. Agents should end the turn after opening or updating a PR unless asked to wait or the task requires a result. Start a CI or review watcher only when the user explicitly requests one. Draft PRs and PRs stacked on another branch run no lanes, so a green `ci-ok` there does not mean the code was tested.

For desktop frontend screenshots, GIFs, and renderer visual verification, use the headless web path by default (`npm run web:capture` or `npm run web:preview` in `frontend/` — picks a free port, uses the Rosé Pine dark theme at a fixed viewport, strips `AO_*` env vars, and never touches `~/.ao`). `web:preview` reuses the server already running for this worktree. Stop previews only with `npm run web:preview -- --stop` (or `npm run web:capture -- --stop`), which stops only what this worktree recorded in `frontend/.web-preview/`; never `pkill` or `kill` them by name, since other worktrees run the same command. On Windows, where `--stop` cannot verify ownership, stop it with Ctrl+C in its terminal. Fall back to the full Electron app (`.agents/skills/ao-desktop-dev/SKILL.md`) only when a change needs real Electron, native OS behavior, or a live daemon/PTY (main/preload/IPC, macOS vibrancy or native chrome, `WebContentsView` browser composition, live terminals, mutating daemon/SQLite flows, OS pickers/editor handoff, auto-updater, Cloud OAuth, or native dictation). Never use the user's real `~/.ao` data.

## Coding conventions

- Keep every change surgical and directly tied to the task. Avoid drive-by cleanup, broad renames, formatting churn, speculative abstractions, and architectural refactors unless the task explicitly asks for them.
- Do not add code comments. Use clear names and simple code instead. Add a comment only when it is essential (a constraint or workaround the code cannot show) or a linter or tool requires it (`//go:` directives, sqlc `-- name:`, `// @vitest-environment`), and keep it to one short line.
- Do not add abstractions for one-off use cases. Add helpers only when they remove duplication across real call sites.

## Testing policy (fix proof vs. permanent CI tests)

Every bug fix or behavior change still needs verification proof in the PR (`## Testing` and `## Before / After` — a repro command, temporary test, API/daemon output, or before/after screenshot/recording). That proof does **not** automatically belong in CI forever.

Commit a new permanent CI test (or add cases to an existing suite) only when it clears this keep bar. **Both** must hold:

1. **Catches a real gap:** It protects against a realistic regression that existing checks (Go compiler, `tsc`, `golangci-lint`, existing unit tests, or E2E suites) do not already catch.
2. **Clears the consequence bar:** The regression would warrant a hotfix or hits a high-consequence area — security/auth/origin boundaries, data loss or corruption (dirty worktrees, SQLite migrations/pragmas, auto-updater), concurrency/races (`-race`), core orchestration/protocol state machines, or a primary user journey.

Default to **`Tests kept: none`** when verification proof is enough:

- **Do not commit permanent tests for** cosmetic UI/CSS/copy polish, narrow one-off layout tweaks, type-guaranteed invariants, mock-mirror tests that only assert mock call counts, or redundant table rows that exercise the same branch.
- **Avoid one-test file sprawl:** Extend an existing test file when a test clears the keep bar instead of creating a new `*_test.go` or `*.test.ts(x)` file. In Vitest, every file pays environment/setup/import boot overhead; add `// @vitest-environment node` at the top of any pure-logic `.test.ts` file that does not touch the DOM.
- **Prefer real boundaries over heavy mocks:** For multi-step backend flows, prefer real-daemon tests in `backend/e2e/` over wiring fake runtime/workspace/store stubs. Do not add new tests for frozen historical SQLite migrations beyond current-schema and upgrade invariants.
- **No network in tests** unless the package already has an integration/e2e pattern for it. Prefer `httptest`, fakes, and injected dependencies.
- **CI visibility:** The `changes` job runs `scripts/ci-test-delta.mjs` on PRs to report net test files, lines, and cases so reviewers can apply this keep bar.

## Hard rules and boundaries

These hold everywhere. The area guides add their own.

- **The daemon's primary listener stays on `127.0.0.1` and unauthenticated.** Do not change its bind host or add auth to it. Every other network rule is in [backend/AGENTS.md](backend/AGENTS.md#network-listeners).
- **The CLI, desktop and mobile apps are thin clients.** Product behavior goes in the daemon.
- **Never store display status.** It is derived from durable facts at read time.
- **A failed or unknown runtime probe is not proof that a session is dead.**
- **Never force-delete a dirty registered worktree.**
- **Never edit a merged SQLite migration.** Add a new one.
- **Never hand-edit generated files:** `backend/internal/storage/sqlite/gen/`, `backend/internal/httpd/apispec/openapi.yaml`, `frontend/src/api/schema.ts`, `frontend/src/renderer/routeTree.gen.ts`.
- **All AO state lives under `~/.ao`.** The next section lists the only exceptions.
- Do not commit local run state, daemon data, temporary worktrees, build outputs, or credentials.

### Writes outside `~/.ao`

The data dir, `running.json`, worktrees and Electron's `userData` (Chromium cache, cookies, storage, crash dumps) must resolve under `~/.ao`, overridable with `AO_DATA_DIR` and `AO_RUN_FILE`. Never use `~/Library/Application Support` or another OS default location for AO state. `frontend/src/main.ts` pins `userData` to `~/.ao/electron`; do not remove that override.

Reads allowed outside `~/.ao`, only when the user starts them:

- **Browser-profile import** reads validated, known source-profile files. It never writes to the source profile, keeps source paths out of the renderer, and puts every snapshot, staging file and result under `~/.ao`.
- **Session import** may read Conductor's `~/Library/Application Support/com.conductor.app/conductor.db`, opened with SQLite `mode=ro` and never written or checkpointed.

Writes allowed outside `~/.ao`. None of them holds AO state:

- **Chrome native-messaging manifest** (`dev.ao.browser_bridge.json`): Chrome finds native hosts only in its own `NativeMessagingHosts` directory (the registry on Windows). Written only by `ao browser chrome setup`, deleted by `remove`, and points at a wrapper under `~/.ao`. The wrapper, endpoint file and unpacked extension stay under `~/.ao`.
- **User service definition**: `ao service install` writes `~/Library/LaunchAgents/dev.agent-orchestrator.serve*.plist` (macOS) or `${XDG_CONFIG_HOME:-~/.config}/systemd/user/agent-orchestrator-serve*.service` (Linux). It holds only the command line and environment of `ao serve --foreground`; `uninstall` removes it.
- **CLI launcher**: `scripts/install.sh` writes `~/.local/bin/ao` (or `$AO_INSTALL_BIN_DIR/ao`), a three-line script that runs `~/.ao/host/current/resources/daemon/ao`. It replaces only its own launcher or a symlink to that exact target (the one `setup-self-hosted.sh` makes), never another `ao`. Delete the file to remove it.
- **Linux link handler**: an AppImage writes `${XDG_DATA_HOME:-~/.local/share}/applications/agent-orchestrator-ao-app.desktop` and runs `xdg-mime default` for `x-scheme-handler/ao-app` and `x-scheme-handler/ao`, which records the default in `${XDG_CONFIG_HOME:-~/.config}/mimeapps.list`. xdg-open finds URL handlers only there, and an AppImage installs none.
  - The entry holds only `Exec` (the .AppImage file) and `MimeType`, mode 0644.
  - The packaged AppImage writes it on start when it is missing or different; `ao start` does the same for an AppImage. deb/rpm builds never write it, and neither writer accepts a path holding `%` (GLib would ignore the entry).
  - The app removes it on start once the file it names is gone. Otherwise delete it, or move the default with `xdg-mime default <other>.desktop x-scheme-handler/ao-app`.
- **Simulators and emulators made for a session**: `xcrun simctl` and `avdmanager` keep devices only in their own folders, `~/Library/Developer/CoreSimulator/Devices` and the Android AVD folder (`~/.android/avd` by default).
  - `ao device open` makes one there when none is free, or for `--own` and `--model`. In an emulator's folder Orchestrator also sets the name, keyboard and GPU in `config.ini` and writes `orchestrator-made.txt`, a token that proves it made that emulator.
  - The daemon deletes one 3 days after its session ended and it was last used, a simulator with its `~/Library/Logs/CoreSimulator/<udid>`. It deletes only a device recorded in `~/.ao/data/devices/made.json` that is off, unused and not renamed; never one Orchestrator did not make. The user can delete any that is off through `/api/v1/storage`.

A new exception needs a line here in the same PR.

## API contract changes

The daemon API is code-first; the OpenAPI spec and the frontend types are generated.

1. Edit `backend/internal/httpd/controllers/dto.go` (shapes) and `backend/internal/httpd/apispec/specgen/build.go` (operations; add a `schemaNames` entry for each new named type).
2. Run `npm run api` from the root. It runs `api:spec`, then `api:ts`.
3. Run `cd backend && go test ./internal/httpd/...` for spec drift and route parity. It does not cover `schema.ts`; the `codegen-drift` CI job does.
4. Commit `openapi.yaml` and `frontend/src/api/schema.ts` with the Go change.

The CLI's hand-mirrored DTOs are a deliberate manual boundary and are not generated.

## Distribution

- The **desktop app** (GitHub Releases) is the canonical, auto-updating install path. Point users there first.
- **npm is frozen.** `0.10.3` is the final version of `@aoagents/ao`. It stays as a legacy on-ramp whose `ao start` fetches and opens the desktop build. Do not add features, docs, or flows that treat npm as the way to install AO.
- **Exactly one publisher.** Only the designated release conductor runs a real publish, on any channel. Use the fork dev loop for test builds. See `frontend/docs/desktop-release.md`, "Hard rule: exactly one publisher".
- **Verify macOS artifacts with `frontend/scripts/verify-mac-artifact.sh`, never by hand.** Plain `unzip` breaks the seal and yields a convincing false failure; `spctl` without `-vv` prints nothing on success.
- **macOS ships both a `.zip` and a `.dmg`.** The dmg is for first install only. The zip and `latest-mac.yml` must keep publishing forever: electron-updater cannot install an update from a dmg. macOS differential updates are permanently disabled; see issues #3151 and #3267.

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

- Follow `.agents/skills/pr-description/SKILL.md` for every PR description: verified change counts first, then the impact, then before-and-after evidence, with screenshots or recordings for UI changes.
- Open PRs as drafts while you are still working on them. CI and AI review feedback on unfinished work mostly tells you things you already know, which clutters your context and spends shared runner time and review budget. Moving a PR to ready is your own call, with no need to ask: do it once you are satisfied the work is complete and outside feedback would tell you something new. If that feedback leads to major rework, the PR can go back to draft.
- Before handing over a PR, run the CI jobs for the areas you touched locally, with the workflow's commands, pinned runtimes and complete suites, not only focused tests. Fix failures and rerun the affected suites, then address remote failures when reported. If a job cannot run locally (another OS, Docker, credentials), say exactly which one and leave verification to CI. Never label it locally passed. Never run publishing or a production deployment as a validation step.
- Branch from `main` unless explicitly continuing an existing PR.
- Keep one issue per PR. If asked for separate work, create a separate branch and PR.
- Use conventional commit messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Explain intentional omissions in the PR body.
- When a change makes a statement in a doc or in an `AGENTS.md` wrong, fix that statement in the same PR.
