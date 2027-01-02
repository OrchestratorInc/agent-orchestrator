# Documentation map

This repository is edited by humans and by coding agents. Both need to know two
things quickly: which document describes a given concern, and which artifact is
the **source of truth** for it when documents disagree.

AO's documentation has two layers. They grew organically; this page names them
so the split is intentional rather than incidental.

| Layer                     | Audience                      | Examples                                                        | How it stays correct                                    |
| ------------------------- | ----------------------------- | --------------------------------------------------------------- | ------------------------------------------------------- |
| Human-facing docs         | Contributors, users           | `README.md`, `CONTRIBUTING.md`, `docs/`, https://docs.orchestrator.inc | Review. Prose describes code; it can lag behind it.     |
| Machine-readable contract | Coding agents, CI, generators | `openapi.yaml`, `AGENTS.md`, embedded skills, sqlc `gen/`       | Generated from source and/or checked by CI drift gates. |

The rule of thumb: **if an artifact in the contract layer disagrees with prose,
generated contracts and their source win** for implemented behavior. Handwritten
operating rules and skills still need comparison with current code and tests;
being listed in the contract layer does not make their prose drift-proof.

## Human-facing layer

| Document                                                    | Covers                                                                       |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [README.md](../README.md)                                   | Product overview, install, quickstart, top-level doc index.                  |
| [CONTRIBUTING.md](../CONTRIBUTING.md)                       | How to pick up work, claim issues, and open PRs.                             |
| [docs/README.md](README.md)                                 | Index of the repository's architecture and reference docs.                   |
| [docs/architecture.md](architecture.md)                     | Backend mental model, lifecycle, persistence/CDC, status derivation.         |
| [docs/backend-code-structure.md](backend-code-structure.md) | Package ownership rules for the Go backend.                                  |
| [docs/development.md](development.md)                       | Prerequisites, build, test, and troubleshooting for local development.       |
| [docs/STATUS.md](STATUS.md)                                 | What ships on `main` today and what is in flight.                            |
| [docs/documentation-coverage.md](documentation-coverage.md) | Public-manual coverage, release baseline, and unverified hands-on paths.     |
| [docs/adr/](adr/)                                           | Architecture decision records: why a boundary exists, not just what it is.   |
| https://docs.orchestrator.inc                                          | Published product documentation for end users.                               |
| [frontend/src/docs/content/](../frontend/src/docs/content/)  | MDX sources for the public manual; `meta.json` files preserve navigation and order. |

These documents explain intent and rationale. They are reviewed by people and
CI checks only that their links, repo paths and npm scripts exist
(`node scripts/check-doc-links.mjs`). Treat them as the _why_ and confirm the
_what_ against the contract layer below.

For capability claims, compare the worker, Chat-driver, and reviewer registries
separately. For user flows, check the renderer and daemon wiring as well as
DTOs. The public manual uses the latest stable desktop release as its user
baseline: **v0.16.1, published 17 December 2026 UTC** at the time of this review.
Contributor docs such as `docs/STATUS.md` describe the checked-out revision of
`main`, which can be ahead of that release. Gated Cloud behavior needs a
separate deployed-environment check; source and a healthy public endpoint do
not prove an authenticated user journey. The [coverage checklist](documentation-coverage.md)
records those limits and any post-release differences.

## Machine-readable contract layer

| Artifact                                                               | Source of truth for                                                     | Generated from / defined in                                                                                            | Drift gate                                                                                                                                                               |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backend/internal/httpd/apispec/openapi.yaml`                          | Daemon HTTP API: routes, request/response shapes, errors                | `backend/internal/httpd/controllers/dto.go` + `backend/internal/httpd/apispec/specgen/build.go` via `npm run api:spec` | `TestBuild_MatchesEmbedded` (embedded spec matches generator output) and `TestRouteSpecParity` (every registered route is in the spec) in `go test ./internal/httpd/...` |
| `frontend/src/api/schema.ts`                                           | Typed client the frontend uses to talk to the daemon                    | `openapi.yaml` via `npm run api:ts`                                                                                    | `codegen-drift` job in `.github/workflows/go.yml` regenerates and fails on `git diff`                                                                                    |
| `backend/internal/storage/sqlite/gen/`                                 | Query/DTO code for SQLite storage                                       | `backend/internal/storage/sqlite/queries/*` + migrations via `npm run sqlc`                                            | `codegen-drift` job in `.github/workflows/go.yml`                                                                                                                        |
| `backend/internal/storage/sqlite/schema_snapshot.sql`                  | Schema and seeded rows a new, empty database is created from            | `backend/internal/storage/sqlite/migrations/` via `npm run sqlite:snapshot`                                            | `TestSchemaSnapshotIsCurrent` in `go test ./internal/storage/sqlite/`                                                                                                    |
| [AGENTS.md](../AGENTS.md)                                              | Agent operating contract: repo map, checks, hard rules, PR hygiene. `backend/`, `frontend/` and `packages/mobile/` have their own | Hand-written; each `CLAUDE.md` imports the `AGENTS.md` beside it | Links, paths and npm scripts: `scripts/check-doc-links.mjs` in the `doc-links` CI job. Rules are enforced by tests, not by a doc gate |
| `backend/internal/skillassets/using-ao/`                               | The `ao` CLI catalog installed into agent workspaces                    | Hand-written Markdown with YAML frontmatter, embedded in the binary                                                    | `TestEmbeddedSkillFrontmatterIsValidYAML` and sibling tests in `backend/internal/skillassets`                                                                            |
| `MobileAPIVersion` in `backend/internal/httpd/controllers/identity.go` | Contract version negotiated by the mobile client                        | Go constant                                                                                                            | Bump rule documented in the constant's comment and `docs/adr/0003-unauthenticated-identity-probe.md`                                                                     |
| `ao <command> --help`                                                  | Authoritative flag list for every CLI command                           | Cobra command definitions in `backend/internal/cli/`                                                                   | Table tests in `backend/internal/cli/*_test.go`                                                                                                                          |
| Public command reference (`/cli/commands`, `/cli/commands.md`)         | Every public `ao` command, subcommand and flag in the published manual  | The Cobra tree via `go run ./cmd/docsref cli`, rendered by `frontend/src/docs/scripts/cli-reference.mjs` at docs build time | Regenerated on every docs build; `go test ./cmd/docsref` and `frontend/src/docs/scripts/cli-reference.test.ts` check the export and rendering                                              |
| Published agent skill (`/skills/using-ao/`)                            | The `using-ao` guide for agents outside Orchestrator                    | Copied from `backend/internal/skillassets/using-ao/` by `frontend/src/docs/scripts/skill-files.mjs` at docs build time | Same source as the embedded skill, so it cannot drift from `ao skills install`                                                                                           |

The CLI's hand-mirrored DTOs (`backend/internal/cli/`) are a deliberate manual
boundary: they are not generated from `openapi.yaml`, and wire compatibility is
covered by tests rather than a generator. See "API contract changes" in
[AGENTS.md](../AGENTS.md).

## How to keep the layers in sync

- **Changing the daemon API**: edit `dto.go` and `build.go`, run `npm run api`,
  commit `openapi.yaml` and `schema.ts` with the Go change. CI fails otherwise.
- **Changing storage**: edit queries or add a migration, run `npm run sqlc`
  (and `npm run sqlite:snapshot` for a migration), commit `gen/` and
  `schema_snapshot.sql`. Never hand-edit either or already-merged migrations.
- **Changing a hard rule or boundary**: update the `AGENTS.md` that states it in the same PR, and
  add an ADR under `docs/adr/` when the rule is a decision that needs rationale.
- **Changing `ao` CLI behavior**: update the command, its table test, and the
  matching page under `backend/internal/skillassets/using-ao/commands/`.
- **Changing prose only**: fine, but if the prose describes a contract artifact,
  re-read that artifact first. Prose follows the contract, not the reverse.

## Where to add new documentation

- A user needs it to use the product: https://docs.orchestrator.inc (source under
  `frontend/src/docs/content/`).
- A contributor needs it to change the code: `docs/`, and add a row to
  [docs/README.md](README.md).
- An agent needs it to operate safely in the repo: the root `AGENTS.md`, or the one
  in `backend/`, `frontend/` or `packages/mobile/` when it applies only there.
- An agent needs it to use the `ao` CLI at runtime: `backend/internal/skillassets/using-ao/`.
- It is a decision with trade-offs: `docs/adr/`.
