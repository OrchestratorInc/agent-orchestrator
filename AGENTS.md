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
- CI starts only the lanes your changed paths need (`scripts/ci-lanes.mjs`). Use `ci-ok` when checking the overall result. Agents should end the turn after opening or updating a PR; if the task needs passing CI or another PR event, subscribe with `pr_watch` / `ao pr watch` and end the turn when Background CI is on, and otherwise recheck in the foreground. Start another CI or review watcher only when the user explicitly requests one. Draft PRs and PRs stacked on another branch run no lanes, so a green `ci-ok` there does not mean the code was tested.

For any change to what the Expo app shows or does, wherever the code is, follow `.agents/skills/mobile-dev/SKILL.md` from the start. If a person could see or feel the difference, test it on iOS and Android with demo data, then show them the screenshots or recordings and wait for their answer before pushing or opening a pull request, including a draft.

For desktop frontend screenshots, GIFs, and renderer visual verification, use the headless web path by default (`npm run web:capture` or `npm run web:preview` in `frontend/` — picks a free port, uses the Rosé Pine dark theme at a fixed viewport, strips `AO_*` env vars, and never touches `~/.ao`). `web:preview` reuses the server already running for this worktree. Stop previews only with `npm run web:preview -- --stop` (or `npm run web:capture -- --stop`), which stops only what this worktree recorded in `frontend/.web-preview/`; never `pkill` or `kill` them by name, since other worktrees run the same command. On Windows, where `--stop` cannot verify ownership, stop it with Ctrl+C in its terminal. Fall back to the full Electron app (`.agents/skills/ao-desktop-dev/SKILL.md`) only when a change needs real Electron, native OS behavior, or a live daemon/PTY (main/preload/IPC, macOS vibrancy or native chrome, `WebContentsView` browser composition, live terminals, mutating daemon/SQLite flows, OS pickers/editor handoff, auto-updater, Cloud OAuth, or native dictation). Never use the user's real `~/.ao` data.

## Coding conventions

- Keep every change surgical and directly tied to the task. Avoid drive-by cleanup, broad renames, formatting churn, speculative abstractions, and architectural refactors unless the task explicitly asks for them.
- Do not add code comments. Use clear names and simple code instead. Add a comment only when it is essential (a constraint or workaround the code cannot show) or a linter or tool requires it (`//go:` directives, sqlc `-- name:`, `// @vitest-environment`), and keep it to one short line.
- Do not add abstractions for one-off use cases. Add helpers only when they remove duplication across real call sites.

## Testing policy (fix proof vs. permanent CI tests)

Every change needs proof in the PR. Give the check and result. For UI changes include matched before and after images. That proof does **not** automatically belong in CI forever.

Commit a new permanent CI test (or add cases to an existing suite) only when it clears this keep bar. **Both** must hold:

1. **Catches a real gap:** It protects against a realistic regression that existing checks (Go compiler, `tsc`, `golangci-lint`, existing unit tests, or E2E suites) do not already catch.
2. **Clears the consequence bar:** The regression would warrant a hotfix or hits a high-consequence area — security/auth/origin boundaries, data loss or corruption (dirty worktrees, SQLite migrations/pragmas, auto-updater), concurrency/races (`-race`), core orchestration/protocol state machines, or a primary user journey.

Default to no permanent tests when verification proof is enough. Either way, report it alongside the proof (`Tests kept: none`, or what the kept tests protect).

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
- **Windows CLI launcher**: `scripts/install.ps1` writes `%USERPROFILE%\.local\bin\ao.cmd` (or `$env:AO_INSTALL_BIN_DIR\ao.cmd`), a three-line batch file that runs `~/.ao/host/current/resources/daemon/ao.exe`. It refuses a launcher it did not write. Delete the file to remove it.
- **Windows user PATH**: unless `-NoPath` is given, `scripts/install.ps1` adds that bin folder to the user `Path` value under `HKCU\Environment`, keeping the raw expandable entries, and appends nothing when the folder is already on it. Delete that entry to remove it; the launcher in it can be deleted on its own.
- **Windows service definition**: `ao service install` writes `%LOCALAPPDATA%\ao\service\agent-orchestrator-serve*.xml` with its `.cmd` wrapper and `.pid` file, and registers the Task Scheduler task `\agent-orchestrator-serve*` that runs that wrapper at logon. The files hold only the command line, environment and last PID of `ao serve --foreground`; `uninstall` deletes the files and the task.
- **Linux link handler**: an AppImage writes `${XDG_DATA_HOME:-~/.local/share}/applications/agent-orchestrator-ao-app.desktop` and runs `xdg-mime default` for `x-scheme-handler/ao-app` and `x-scheme-handler/ao`, which records the default in `${XDG_CONFIG_HOME:-~/.config}/mimeapps.list`. xdg-open finds URL handlers only there, and an AppImage installs none.
  - The entry holds only `Exec` (the .AppImage file) and `MimeType`, mode 0644.
  - The packaged AppImage writes it on start when it is missing or different; `ao start` does the same for an AppImage. deb/rpm builds never write it, and neither writer accepts a path holding `%` (GLib would ignore the entry).
  - The app removes it on start once the file it names is gone. Otherwise delete it, or move the default with `xdg-mime default <other>.desktop x-scheme-handler/ao-app`.
  - A deb/rpm install makes its own `agent-orchestrator.desktop` the default for both schemes on start, which GLib records in the same `mimeapps.list`.
- **OpenCode 2 session media**. On resume or export, AO restores missing attachments from the previous private store to OpenCode’s native `opencode/blobs` directory under the session’s data home. Only files referenced by that conversation and matching their content hash are copied. Existing files are left alone.
- **Grok's login lock**: while it reads Grok's plan limits, the daemon holds Grok's own lock, `auth.json.lock` beside Grok's `auth.json` (`~/.grok` by default), and writes its PID and the time there as Grok does, so a refused renewal cannot empty the saved login. It never writes `auth.json`. The daemon creates the lock file if it is missing, as Grok does; it is safe to delete while neither Grok nor the daemon runs.
- **Simulators and emulators made for a session**: `xcrun simctl` and `avdmanager` keep devices only in their own folders, `~/Library/Developer/CoreSimulator/Devices` and the Android AVD folder (`~/.android/avd` by default).
  - `ao device open` makes one there when none is free, or for `--own` and `--model`. In an emulator's folder Orchestrator also sets the name, keyboard and GPU in `config.ini` and writes `orchestrator-made.txt`, a token that proves it made that emulator.
  - The daemon deletes one 3 days after its session ended and it was last used, a simulator with its `~/Library/Logs/CoreSimulator/<udid>`. It deletes only a device recorded in `~/.ao/data/devices/made.json` that is off, unused and not renamed; never one Orchestrator did not make. The user can delete any that is off in Settings › Storage.

A new exception needs a line here in the same PR.

## Third-party code and licenses

AO is Apache-2.0. Treat every line from another project as a licensing decision, not a shortcut.

- **Write AO's own implementation.** Do not copy or line-by-line port code from other products. Studying another product's behavior, UI, and docs for research is fine. Reading its source in order to reproduce it is not: work from the requirement and AO's own architecture.
- **Prefer a dependency to a copy.** When outside code is worth reusing, add it as a declared package dependency instead of pasting it into the tree.
- **Copy only what the license allows.** If copying is genuinely necessary, the source must be under a license compatible with Apache-2.0 distribution: MIT, BSD-2/3-Clause, ISC, Apache-2.0, or Zlib. Never copy code that is GPL, AGPL, LGPL (into AO's own sources), MPL (outside its own files), source-available (BSL, SSPL, Elastic, FSL, Commons Clause), unlicensed, from a private or leaked repository, or of unknown origin. Code with no LICENSE file is all rights reserved, not free to take. The same applies to assets: icons, fonts, images, and sounds need a license that allows redistribution.
- **Carry the notice with the code.** Any copied or ported portion, including a translation into another language, must keep the upstream copyright and license text in the repo. Keep any upstream license header in the file. If the upstream project has a `NOTICE` file, carry its applicable attribution notices too (Apache-2.0 Section 4 requires them in derivative works). Add an entry to the root `THIRD_PARTY_NOTICES.md` (create it if it does not exist) naming the project, its URL, the commit it was taken from, the AO files that contain it, the full license text, and any applicable `NOTICE` text. The notice must also ship with every release artifact that contains the code, not only sit in the repo. A component that ships its own notice file records the notice there as well (for example, `frontend/scripts/build-wake-helper.mjs` ships only `frontend/native/wake-helper/THIRD_PARTY_NOTICES.md` beside the helper). For any other artifact, such as the desktop app or the `daemon` built from `backend/`, make sure the root `THIRD_PARTY_NOTICES.md` is packaged with it, adding an entry to `extraResourcesForPlatform` in `frontend/forge.config.ts` in the same PR if it is not packaged yet. Assets follow the existing per-file pattern (for example `frontend/src/renderer/assets/agents/LICENSE-codewhale.txt`). A "ported from X" comment is attribution, not license compliance; it does not replace the notice.
- **Say so in the PR.** The PR body must list every copied or ported portion with its source, license, and notice entry. If you cannot establish the license, stop and ask instead of copying.

## API contract changes

The daemon API is code-first; the OpenAPI spec and the frontend types are generated.

1. Edit `backend/internal/httpd/controllers/dto.go` (shapes) and `backend/internal/httpd/apispec/specgen/build.go` (operations; add a `schemaNames` entry for each new named type).
2. Run `npm run api` from the root. It runs `api:spec`, then `api:ts`.
3. Run `cd backend && go test ./internal/httpd/...` for spec drift and route parity. It does not cover `schema.ts`; the `codegen-drift` CI job does.
4. Commit `openapi.yaml` and `frontend/src/api/schema.ts` with the Go change.

The CLI's hand-mirrored DTOs are a deliberate manual boundary and are not generated.

## Distribution

- The **desktop app** (GitHub Releases) is the canonical, auto-updating install path. Point users there first.
- **Coding agents, scripts and servers** on macOS and Linux install the CLI only: `curl -fsSL https://orchestrator.inc/cli/install.sh | sh` (`scripts/install.sh`), then the setup command it prints. Point agents there first.
- **npm is frozen.** `0.10.3` is the final version of `@aoagents/ao`. It stays as a legacy on-ramp whose `ao start` fetches and opens the desktop build. Do not add features, docs, or flows that treat npm as the way to install AO.
- **Exactly one publisher.** Only the designated release conductor runs a real publish, on any channel. Use the fork dev loop for test builds. See `frontend/docs/desktop-release.md`, "Hard rule: exactly one publisher".
- **Verify macOS artifacts with `frontend/scripts/verify-mac-artifact.sh`, never by hand.** Plain `unzip` breaks the seal and yields a convincing false failure; `spctl` without `-vv` prints nothing on success.
- **macOS ships both a `.zip` and a `.dmg`.** The dmg is for first install only. The zip and `latest-mac.yml` must keep publishing forever: electron-updater cannot install an update from a dmg. macOS differential updates are permanently disabled; see issues #3151 and #3267.

## PR hygiene

- For every PR, including API submissions, read the [PR description guide](.agents/skills/pr-description/SKILL.md). Give reviewers the decision, trade-off and proof in the first 30 seconds.
- Open PRs as drafts while you are still working on them. CI and AI review feedback on unfinished work mostly tells you things you already know, which clutters your context and spends shared runner time and review budget. Moving a PR to ready is your own call, with no need to ask: do it once you are satisfied the work is complete and outside feedback would tell you something new. If that feedback leads to major rework, the PR can go back to draft.
- Before handing over a PR, run the CI jobs for the areas you touched locally, with the workflow's commands, pinned runtimes and complete suites, not only focused tests. Fix failures and rerun the affected suites, then address remote failures when reported. If a job cannot run locally (another OS, Docker, credentials), say exactly which one and leave verification to CI. Never label it locally passed. Never run publishing or a production deployment as a validation step.
- Branch from `main` unless explicitly continuing an existing PR.
- Keep one issue per PR. If asked for separate work, create a separate branch and PR.
- Use conventional commit messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Explain intentional omissions in the PR body.
- When a change makes a statement in a doc or in an `AGENTS.md` wrong, fix that statement in the same PR.
