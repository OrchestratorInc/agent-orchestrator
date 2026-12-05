# AGENTS.md

Operational guidance for coding agents. It holds only what tests, lints, and generators cannot catch; `node scripts/check-agent-rules.mjs` and the Go/CI suites enforce the rest. Follow [CONTRIBUTING.md](CONTRIBUTING.md) before choosing an issue.

## Layout and commands

- `backend/`: Go `ao` CLI, loopback HTTP daemon, services, SQLite, adapters. `frontend/`: Electron + React supervisor over the generated typed client; keep daemon logic out of it. The AO Cloud control plane is private and reached only through `contracts/cloud/` (`scripts/check-public-boundary.sh`).
- Start with `docs/architecture.md` (boundaries and load-bearing rules), `docs/STATUS.md` (what ships), and `docs/documentation-map.md` (which artifact is the source of truth and its drift gate).
- From the root: `npm run lint` (Go tests + golangci-lint), `npm run frontend:typecheck`, `npm run sqlc`, `npm run api`, `npm run migration:create -- <snake_case_name>`. `.github/workflows/` is the source of truth for CI commands.
- Before any visual or UI decision, read `DESIGN.md` and use its reference implementation map, not whatever another screen does today. Build new UI from shadcn primitives in `frontend/src/renderer/components/ui/`.
- To demo frontend changes, run `ao preview [url]` from inside the session; do not just describe them; say "check the Browser tab" when only passive browser activity changed. To run the real Electron app, follow `.agents/skills/ao-desktop-dev/SKILL.md`, and never touch the user's real `~/.ao` data.

## Coding conventions

- Keep every change surgical and tied to the task: no drive-by cleanup, broad renames, formatting churn, speculative abstractions, or unrequested refactors. Add helpers only when they remove duplication across real call sites.
- The CLI is a thin client over daemon HTTP. Do not port old in-process TypeScript CLI behavior; mirror DTOs in the CLI rather than importing controllers. New offline exceptions (like `ao triage`, which works with the daemon down and never starts it or opens SQLite) need reviewer agreement and an entry in the import ratchet.
- Keep Cobra commands in their command file, table-tested like neighbouring `backend/internal/cli/*_test.go`. Misuse returns `usageError` (exit 2); other exit codes are defined by `ExitCode` in `backend/internal/cli/root.go`. Preserve API error envelopes and request IDs.
- Functions that do I/O or block take `context.Context` first.
- Tests cover the user-visible behavior changed: happy path, validation, daemon error envelopes, destructive confirmations. No network calls in tests unless the package already has an e2e pattern; prefer `httptest`, fakes, and injection.

## Hard rules

- The primary listener stays on `127.0.0.1`, unauthenticated; never change its bind or add auth. Agent tokens (`AO_TOKEN`) only narrow callers that present one (`httpd/access_gate.go`); no route may come to require a token.
- The only other network bind is the opt-in Connect Mobile LAN listener: on only while enabled, always behind `authMiddleware`, never serving loopback-only control routes. Its unauthenticated exemptions are exactly `GET /api/v1/identity` and `POST /hooks/{key}`; any new one needs its own ADR. Read `docs/adr/` (0001, 0003, 0007, 0008) before touching it.
- Session status is derived at read time from durable facts; never store derived status. A failed or unknown runtime probe is not proof a session is dead. Never force-delete dirty registered worktrees.
- SQLite change events come from DB triggers into `change_log`; do not emit CDC manually from store methods.
- All AO state lives under `~/.ao` (overridable by `AO_DATA_DIR`/`AO_RUN_FILE`), including Electron `userData`, which `frontend/src/main.ts` pins to `~/.ao/electron`. Never use `~/Library/Application Support` or another OS app-data dir for AO state. Narrow, user-initiated exceptions: read-only browser-profile import and Conductor import (SQLite `mode=ro`); `ao browser chrome setup` writing one native-messaging manifest pointing into `~/.ao`; `ao service install` writing one launchd/systemd unit. Each is removed by its own uninstall path and holds no AO state.
- Never commit run state, daemon data, worktrees, build outputs, or credentials.
- Distribution: the desktop app is the install path. npm (`@aoagents/ao`) is frozen; do not add flows that treat it as the way to install. Never run a real publish; only the release conductor does (`frontend/docs/desktop-release.md`).

## Generated artifacts

Do not hand-edit generated code; CI regenerates it and fails on drift. API: edit `backend/internal/httpd/controllers/dto.go` and `backend/internal/httpd/apispec/specgen/build.go`, run `npm run api`, commit `openapi.yaml` and `frontend/src/api/schema.ts`. Storage: edit queries or add a migration, run `npm run sqlc`. Append each new migration to `shippedMigrations` in `backend/internal/storage/sqlite/migrate_burned_versions_test.go`.

## PRs

- Follow `.agents/skills/pr-description/SKILL.md` for the description.
- Branch from `main`, one issue per PR, conventional commit messages. Explain intentional omissions versus the TypeScript original.
- Before handing over, run the CI jobs for the touched area locally with CI's pinned runtimes, full suites included, then verify remote checks. Report any job you could not run locally; never call it passed. Never publish or deploy as validation.
