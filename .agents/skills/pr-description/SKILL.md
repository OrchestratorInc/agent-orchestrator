---
name: pr-description
description: Write or update a pull request description so a reviewer can decide whether to merge, ask a question or inspect the diff.
---

# Write for the merge decision

Give someone 30 seconds to decide. Aim for three short lines or table rows
(roughly 60–100 words). A small docs fix can take two sentences. Spend more
words when a decision depends on them.

- **What changes?** Who had what problem, what happens now, and what matters
  enough to merge? Say what stays possible if someone might fear losing it.
- **Would you merge now?** State your confidence in merging now and why,
  even in a draft. Give the strongest case against. What could break,
  for whom, and why is that likely or unlikely?
  Separate what the evidence settles from a product choice. If you'd wait,
  name the exact question, check or code path that would change your mind.
- **What proves it?** Give the decisive check, observed result and biggest gap.
  Compare like with like, with units and conditions. Include failures. A test
  in the diff hasn't necessarily run. If proof is missing, mark the draft
  incomplete and name the decisive missing check.

Put uncertainty in the claim itself. A reader may remember the headline
and miss the caveat. Say “Visible effect unknown” if all you have
is a name in a diff. The removed code may already have been unused.
Check the old behavior before claiming anyone saw it.

Keep costs and blockers in view. For growth, give the limit per user or
connection, cleanup and unknowns. For removals, trace existing data, older
callers and fallbacks. Flag rollout order and anything a revert won't undo.
Skip scores, checklists, repeated claims and counts that don't explain review effort.

## Proof and depth

Every change needs proof. UI changes need **before and after images** for each
changed state. Match base and head at the same viewport, theme and data.
Caption where to look. Zoom subtle differences and quantify them. Add video
for motion (MP4/MOV URL on its own line). Attach sanitized media to the PR,
never commit it. Missing images mean missing proof.

Keep permanent tests only for realistic gaps in existing checks where a
regression would warrant a hotfix or have serious consequences. Say what
they protect and why, or “Tests kept: none”.

For a two-minute read, put the starting file, rationale, intentional omissions
or repro in optional `<details>`. Never bury a reason to wait there.

## Examples adapted from public PRs

[Memory readings](https://github.com/OrchestratorInc/agent-orchestrator/pull/12926)

> **Merge · high confidence.** With 50 live chats on Linux, median refresh
> time fell from 1.34–1.35 s to 84–88 ms. Both builds listed all 50.
>
> A stopped chat can linger for up to two seconds while the process table
> is cached. Killing a host dropped its row on the next fresh reading.
> No timings on macOS or Windows. Five local suite failures also fail on
> main. Tests kept: none.

[Windows installer](https://github.com/OrchestratorInc/agent-orchestrator/pull/13012)

> **Ask first.** All 63 Windows attempts to install OpenCode via winget
> failed in 14 days. The plan now uses npm. That leaves users without npm
> an extra prerequisite.
>
> I'm confident the winget package is gone, less confident in merging
> before we test. Can we accept requiring npm and confirm detection after
> one real Windows install? Tests kept: none.

## Before handing over

Public PRs use only public context. Describe security fixes as hardening
without exploit steps. Omit private links, session IDs and personal data.
In private repos, link an existing access-controlled session only if safe
for that audience. Never enable sharing to get a link. Check the published
body against the final diff, verify attachments load and preserve others' additions.
