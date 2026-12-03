# AO UI GEN2: agent templates, integration and merge operations

Status: implementation intake and prototype catalog. Fold into the existing AO UI GEN2 sprint and reconcile with its live branch before changing application code. Do not replace Agent Orchestrator’s desktop client or start a separate UI project.

## Product flow

Extend AO’s existing project and agent creation surfaces. Add a template picker with role cards and a preview: name/icon, purpose, capabilities, editable instructions, reporting parent and runtime choice. Show eligibility or missing prerequisites before Create. Importing or previewing a template must launch nothing. Reuse the UI layout and navigation already under development. Support keyboard use, focus return, accessible selected state, and loading, empty and error states.

The two fixed-role seed manifests use Fusion’s portable [`agentcompanies/v1`](https://github.com/Runfusion/Fusion/blob/eb7eef49d5a0fe3e84e99be30e8ed9622a694e35/packages/core/src/agents/agent-companies-types.ts) Markdown format: [Integration](kafo-integration/AGENTS.md) maps to `engineer` and [Merge Queue](kafo-merge-queue/AGENTS.md) maps to `merger`. This is a data interchange fixture, not a live-import approval. The reference catalog starts with Fusion’s CEO, CTO, CMO, CFO, Engineer and CI Engineer presets and their original profiles, plus two KAFO-authored presets. Other upstream presets can be imported deliberately; do not activate any Reviewer preset by default. Keep the upstream source revision and MIT notice for copied content. The screenshot is a reference for the optional picker, not an instruction to copy Fusion’s branding or bring in its scheduler, database or credentials.

## Reuse the DevCo organisation work

DevCo already has departments, workforce, employee profiles and org chart surfaces. Retain DevCo as the authority for organisation structure and reporting assignments. Use its reviewed contract or adapter once available; do not copy private source into this public repo or create a second organisation store. While that integration is unfinished, use AO’s native project/session IDs and an explicit, optional mapping to authorised DevCo IDs. Show unmapped fields honestly. A reporting relationship is descriptive and never grants runtime permissions.

AO’s Electron/React UI observes and controls sessions through the existing typed Go daemon API. Keep authority, scheduling and durable state in the daemon and existing execution services, never in the browser or a new resident scheduler. Reuse current project registration, worktrees, task/session lifecycle, notifications and role-specific configuration. Do not fork the workflow engine or replace the existing GEN2 UI worker’s edits.

## Dedicated roles, one worker by default

- **Integration Agent** owns the consolidation boundary. Receive source SHA, project/repo, rationale, dependencies, affected paths, checks and rollback constraints. Verify a fresh base, reject incompatible slices, assemble one integration branch and push one reviewable PR per coherent slice. Preserve worker provenance and existing PRs.
- **Merge Queue Agent** owns the exact-head readiness decision and native queue or ordered PR backlog. It verifies checks, approvals, holds and existing merge authority. It can act only under that authority and must recheck after head changes. Never bypass a rule, manufacture independent review, clean a queue by cancelling unrelated work, or move held items to ready.
- Both are selectable templates. Default to **one assigned local integration worker per repo with both workflow responsibilities**, with the merge decision and gates verified independently of the worker’s judgement. Do not spawn a second paid session by default. A separate persistent merger is an explicit opt-in, with no overlapping ownership and without passing review obligations to the patch author. No routine AI or third reviewers; keep required independent/human/owner reviews and release approvals. Use existing approved local Codex; no silent key or paid API fallback.

## Runtime policy and UI status

- A per-repo coordinator lease spans both Macs and survives restart safely. Each execution stays in its own worktree. Duplicate start requests must resolve to the existing owner or a clear hold, not a second integration run.
- Determine eligibility before work or check dispatch. A trusted local runner wins if fresh telemetry shows room for a measured peak RAM requirement plus the protected host reserve, without unhealthy memory pressure or swap. Reserve once per physical host across concurrent agents; stale or missing telemetry is unknown capacity, not free capacity. If approved local preflight is allowed, validate the integration SHA then push once. If GitHub must trigger self-hosted CI, push that consolidated SHA once and route required checks to an eligible runner. Respect remote-only rules such as Safi: no validation on the owner's Mac. No paid duplicate when discovery fails.
- Keep the existing required, exact-head and merge-group gates. Isolate payments, auth, finance, migrations, tenant boundaries and contracts when they need separate review or rollback. The UI shows source SHAs, current candidate, worktree/agent ownership, runner decision, paid overflow reason, exact checks, approval status and blocked reason. If a native queue cannot be verified, label it PR Backlog and do not simulate successful enqueues.
- Park while external CI or review is pending; wake on a meaningful result, not a fixed model-poll loop. Record clock time, paid job minutes/provider family and actual aggregate input/cache/output tokens per merged slice. Keep subscriptions, metered API spend and estimates separate.

## Deliver this in the existing GEN2 sprint

1. **Catalog and preview:** connect the JSON catalog to AO’s native creation draft with AO’s schema validation and approved runtime options. Preview/create in an isolated project; prove browsing a card starts no process and importing grants no capability.
2. **Integration and queue:** bind the two roles to existing worktree and merge flows, add per-repo ownership and exact-head evidence, and show why each blocked item cannot advance. No repository protection edits from the UI.
3. **Local-first admission and metrics:** connect the daemon to verified health/lease data, exercise busy hosts, stale telemetry and process restarts, then display measured queue time, paid runner-minutes and token totals.
4. **Acceptance:** in a disposable project, run two independent workers, one integration lease, one candidate PR and one authorised queue/backlog operation. Include duplicate launch, stale SHA, CI failure, held PR, missing approval, RAM pressure and unreachable discovery cases. Confirm no second paid reviewer, unapproved paid fallback, or change to the live UI agent. Reuse the existing DevCo shared policy and release gates.

## Sources

- Fusion [preset registry](https://github.com/Runfusion/Fusion/blob/eb7eef49d5a0fe3e84e99be30e8ed9622a694e35/packages/dashboard/app/components/agent-presets/index.ts) and [draft-to-create mapping](https://github.com/Runfusion/Fusion/blob/eb7eef49d5a0fe3e84e99be30e8ed9622a694e35/packages/dashboard/app/components/agent-presets/agentCreatePayload.ts). See adjacent MIT notice.
- AO [architecture](../../architecture.md), [CLI](../../cli/README.md) and [AO-INTELLIGENCE-001](../../sprints/AO-INTELLIGENCE-001/SPRINT.md). Reconcile existing scope with GEN2 before starting another build lane.
