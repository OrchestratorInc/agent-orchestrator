# AO-INTELLIGENCE-001 — KAFO Intelligent Engineering Orchestrator

Status: proposed implementation sprint; priority P0; lead Codex. Start immediately with eligible audit and policy-development work. Target: Mac Mini, MacBook Pro, AO Desktop and Mobile. Proposed planning horizon: 10 working days, re-estimate after audit; not a release commitment.

## Mission and references
Enhance native AO rather than replace its execution engine. Central governance remains [Cezar DevCo](https://github.com/KAFOAI-COM/cezar-devco), [bootstrap PR 304](https://github.com/KAFOAI-COM/cezar-devco/pull/304), [engineering standard](https://github.com/KAFOAI-COM/cezar-devco/tree/main/tools/kafo-engineering), [managed launcher](https://github.com/KAFOAI-COM/cezar-devco/blob/main/tools/kafo-engineering/run-managed.sh). Functional reference: [Fusion](https://github.com/Runfusion/Fusion); UI research: [Mobbin](https://mobbin.com/explore/web), Linear, Raycast, Better Stack and Vercel. PR 304 was verified merged on 26 November 2026; this does not establish host validation, version pinning, hook compatibility, native enforcement or shared CI readiness.

## Non-negotiable constraints
- One canonical policy authority, existing scoped local memory, existing CI programme and AO execution engine; no duplicates.
- Mandatory readiness for RTK, Graphify, Serena, Context Mode, ccusage and existing local memory. Conditional use per task; not all tools every time.
- Shared additional metered AI API ceiling of USD 200/calendar month across AO-controlled projects, nodes and accounts. Existing subscriptions and CI costs tracked separately. No purchases, upgrades or increases without approval.
- Subscription-first where permitted, independently authorised accounts only; no rate-limit or provider policy circumvention.
- Preserve repository instructions, security/payment/migration/finance/tenant/contract gates, independent review, branch protections and deployment approvals.
- Fail closed for normal autonomous work on unvalidated hosts; allow bootstrap, diagnostics, recovery and policy development. Exceptions only as allowed by DevCo, authorised, scoped, time-bounded and audited.
- Maximum proposed concurrency 24 across organisation, never guaranteed; protect interactive machine use. No credential exposure or cross-project leakage.
- Public repository: do not commit secrets, private project data, raw sensitive telemetry or proprietary Mobbin assets.

## Backlog
All items initially pending. Each item requires tests and independent review. P0 unless marked P1.

| ID | Deliverable | Implementation and acceptance |
|---|---|---|
| AO-001 | Source audit | Map packages, adapters, spawn paths, model/auth, persistence, worktrees, frontend/mobile, CI, existing skills and KAFO modifications; record baseline, dependencies and reusable components. |
| AO-002 | DevCo policy | Load reviewed immutable policy revision, validate identity and permissions, respect stronger repo rules, fail closed on missing/incompatible policy, audit exceptions. |
| AO-003 | Mandatory tools | Reuse bootstrap/doctor; approved versions, per-agent hook smoke tests, native parent/child enforcement. RTK and Context Mode tested separately and together with one owner per rewrite path, raw diagnostics and exit codes preserved. Existing memory only. |
| AO-004 | Hardware monitor | Measure RAM, memory pressure, swap, CPU, thermal, disk, process trees, builds/simulators/containers; profile workloads; reject stale telemetry. |
| AO-005 | Adaptive concurrency | Atomic resource reservations, queues, OS/user reserve, graceful checkpointing, block new launches at critical pressure; prevent runaway spawn and overcommit. |
| AO-006 | Distributed mesh (P1) | Authenticate both Macs, capability registry, heartbeat, task leases with fencing, recovery and worktree isolation; no duplicate active ownership after partition. |
| AO-007 | Budget governor | Central durable ledger, conservative maximum costs, atomic reservations, actual reconciliation, bounded retries, pricing versions, alerts and hard admission; block paid paths without enforceable metering. Concurrent reservations cannot exceed cap. |
| AO-008 | Token/cost analytics | ccusage integration, tokens/cache, task/project/model attribution, actual charges versus API-equivalent estimates and subscriptions, forecast/rework cost; aggregate export for possible Safi integration. |
| AO-009 | Account registry | Multiple authorised Anthropic/OpenAI profiles and approved providers, secure credential storage, isolated runtime state, auth refresh, capabilities and project eligibility. No cross-account leakage. |
| AO-010 | Account allocation | Eligible subscription-first routing, health and permissions, auditable choice; queue or approved API fallback within cap. Never circumvent limits. |
| AO-011 | Task classifier | Deterministic-first complexity, risk, scope, capabilities, priority and cost classification; representative tests; no silent risk downgrade. |
| AO-012 | Model router | Discover/reuse existing Claude selection skill, provider-independent model/effort catalogue, escalation/de-escalation, bounded retries, policy-constrained manual pins, routing audit. |
| AO-013 | Session handover | Preserve requirements, branch/worktree, decisions, context, tests and failures; checkpoint model/agent switches without state loss or duplicate execution. |
| AO-014 | Context optimiser | Existing memory first, Graphify architecture, Serena symbols, RTK shell, Context Mode large results; freshness, raw evidence and scoped access; benchmark quality and token reduction. |
| AO-015 | Context caching (P1) | Exact input/revision/tool version/trust-scope keys, invalidation, shared task evidence and duplicate detection; no second memory store or stale sensitive evidence. |
| AO-016 | UI research | Inspect AO/Fusion source and relevant Mobbin flows where accessible; document design references, licence/attribution, reusable components and accessibility. |
| AO-017 | Theme/accessibility | Graphite default, warm evening, Nord, Tokyo Night, Ember, soft light, system; semantic tokens, adjustable typography/density, keyboard, reduced motion, WCAG 2.2 AA applicable web surfaces. |
| AO-018 | Command centre | Real project/agent/node/account/budget/CI/policy telemetry; actionable blocked reasons and routing explanations; no fabricated live metrics. |
| AO-019 | Workboard/session UI | Enhance existing Kanban, cards, filters, navigation, chat, terminal, browser, files and review; no existing functionality regressions. |
| AO-020 | Missions/workflows (P1) | Mission/sprint/milestone/feature/task hierarchy and dependency/workflow editor using existing execution engine; approval gates. |
| AO-021 | Mobile command centre (P1) | Secure alerts, node monitoring, tasks, budget and policy status; identical server-side admission and authorisation as desktop. |
| AO-022 | Central CI integration | Discover CI Reset status, consume approved immutable workflow SHAs, preserve technology-specific and risk gates, pull_request and applicable merge_group; missing required evidence blocks merge. |
| AO-023 | CI analytics (P1) | Runner queues, durations, cache, failures, retries and routing to owning worker; target under two minutes only for eligible low-risk PRs. |
| AO-024 | Merge governance | Verify current required checks, independent approvals, branch/queue and release protections; no bypass or admin changes without approval. |
| AO-025 | Security/isolation | Threat model, credential redaction, node authentication, worktree/cache/project separation, policy integrity; no unresolved high/critical release defects. |
| AO-026 | Benchmarking | Controlled fixed-model vs adaptive tasks, cost/context, rework, quality, concurrency and hardware tests; reproducible before/after evidence. |
| AO-027 | Host/pilot validation | Both Macs, approved versions, hooks, adapters, rollback and measured capacity; pilot LastTable, GrowthOS, Safi before wider rollout. |
| AO-028 | Release/documentation | Feature flags, migration compatibility, recovery, operator docs, independent review and tested rollback; preserve existing sessions and config. |

## Sequence and dependencies
Days 1–2: audit (001), policy discovery, UI research (016). Days 1–4: policy/preflight (002–003), hardware safety (004–005), budget admission (007–008). Days 3–6: accounts (009–010), context (014–015), themes (017). Days 4–7: classifier/router/handover (011–013), mesh (006). Days 3–8: CI integration (022–024), UI (018–021). Days 7–10: security, evaluation, pilot, release (025–028). Re-estimate if blockers. UI work and synthetic tests can proceed independently; normal autonomous work and concurrency expansion require validated hosts and gates. P1 items may extend beyond the initial timebox; do not waive acceptance criteria.

## Budget and scheduler defaults
Proposed adjustable subdivisions: development $80, advanced reasoning $50, review/security $30, research/context $20, emergency reserve $20. Alerts at $100/$150/$180/$190; increasingly restrict discretionary metered work, block at exhausted ceiling. All subdivisions share one cap. Use provider-side controls where available; account for delayed billing, external consumption and unknown charges; never claim an organisation-wide guarantee for uncontrolled external calls. Unknown usage or unbounded pricing must block paid dispatch until reconciled. Use integer monetary units, durable idempotency keys and transactional reservations; reconcile crash/retry/month rollover without dropping outstanding liability. ccusage is not actual billing or quota.

Proposed 25% protected RAM reserve, calibrated on each Mac; memory pressure, CPU, thermal and disk checks in addition to memory estimates. Mac Mini primary, MacBook Pro secondary, workload-based allocation. Stale telemetry or invalid host blocks dispatch. No automatic migration of running processes without safe checkpoint and lease transfer.

## Routing and context
Routine docs and exploration: deterministic tools/lightweight models. Simple fixes: economical capable coding model. Complex implementation: advanced coding. Architecture/security/payments: high reasoning and required independent review. CI failures: bounded escalation based on complexity. Configurable catalogue, no hardcoded current model names. Record selected runtime, model, effort, account eligibility, cost estimate, rationale and policy revision. Safe switching at checkpoints; preserve manually pinned eligible choices. Fresh raw evidence for sensitive decisions; no context or graph upload to unapproved services. Graphify AST refresh where suitable; semantic indexing explicitly budgeted.

## UI deliverables
Command centre, organisation workboard, projects, missions, agents, sessions/terminal, accounts, model decisions, nodes, actual budget and committed spend, token efficiency, CI/PRs, compliance, productivity, alerts/audit and settings. Existing AO interaction paths remain available. Soft graphite palette proposal: canvas #191b20, surface #262a31, border #383e48, text #d8dee8, accent #8eada7; validate contrast rather than assume. Study Fusion actual components; reuse only compatible licensed components after licence review with notices. Mobbin patterns are references, not assets to copy. Responsive and mobile parity, command palette, keyboard navigation, reduced motion and visual regression tests.

## Gates and evidence
G0 source audit/baseline; G1 approved policy, versions, hooks and host readiness; G2 resource safety; G3 financial safety; G4 account/model/context intelligence; G5 authenticated distributed execution; G6 UI/accessibility; G7 CI/security; G8 pilot; G9 release/rollback. These are planning gates, not existing GitHub check names. Record evidence, commit SHA, test commands, results, environment and reviewer for each. Do not require the proposed KAFO CI Gate until implemented and validated. Preserve existing required checks meanwhile.

## Evaluation
Targets, not verified claims: 30–60% unnecessary context reduction; 20–40% incremental API cost reduction; 15–35% routine task speed improvement; 20–50% effective throughput improvement. Compare representative successful tasks, same scope and quality criteria, include rework and retries. Zero preflight bypass, unauthorised credential exposure, cross-project memory leakage, duplicate active task ownership or required CI bypass. Every routing decision audited. AO-controlled additional API spend <= $200. No unresolved release blockers; applicable accessibility AA.

## Delivery and definition of done
Maintain audit, dependency map, backlog, risk register, decision log, validation evidence, benchmark results, release readiness and rollback instructions under this sprint or existing canonical repo structure. Small independent reviewed PRs, isolated worktrees, feature flags, no production deployment or admin modifications without applicable approval. Validate both Macs and pilot projects. Sprint is done only when all required capabilities and gates pass with evidence, existing AO functionality and governance are preserved, and rollback is tested. No source implementation, live host checks, CI gate verification or benchmarks are claimed by this document.

See [CODEX.md](CODEX.md) for the execution directive.
