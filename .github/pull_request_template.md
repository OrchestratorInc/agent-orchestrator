Code changes: +<added> -<deleted>\
Tests: +<added> -<deleted>\
Others: +<added> -<deleted>

**Impact:** What gets better, by how much, and what it costs.

## What

Brief description of the change.

## Why

Problem this solves / issue it closes (e.g. `Fixes #123`).

## Before / After

| Before | After |
| --- | --- |
| Screenshot, recording, or behavior before the change | The same view or behavior after the change |

- UI changes: add a screenshot of each changed state, or a short recording for flows and animations.
  Put MP4/MOV recordings on their own line below the table so GitHub shows the player.
- Other changes: compare output, API responses, errors, or numbers.
- Nothing visible: write `No user-visible change` and why.

## How

Key implementation decisions, trade-offs, or areas reviewers should focus on.
Call out intentional omissions (especially vs older TypeScript behavior) when relevant.

## Site impact

Docs pages updated in this PR, and orchestrator.inc pages that need a change (the fact that changed, suggested wording, any new page proposed, the companion `ao-landing` PR if any). See `AGENTS.md`, "Docs and orchestrator.inc pages". If this isn't `none`, post one comment tagging @somewherelostt and @illegalcall with this list. Write `none` if no user-facing fact changes.

## Testing

- **Proof:** How you verified the change (commands, repro, temporary test, logs, or captures).
- **Tests kept:** Permanent CI tests added/updated and why they clear the `AGENTS.md` keep bar (write `none` when verification proof is enough).

## Checklist

- [ ] Branched from `main` (or continuing an existing PR branch)
- [ ] One focused change; links the related issue when applicable
- [ ] Follows [AGENTS.md](https://github.com/OrchestratorInc/agent-orchestrator/blob/main/AGENTS.md) conventions and PR hygiene
- [ ] Impact and Before / After filled in; UI changes include screenshots or a recording
- [ ] Verification proof recorded; any permanent tests added clear the `AGENTS.md` keep bar (or `Tests kept: none`)
- [ ] Site impact filled in; docs updated, site pages listed and maintainers tagged once (or `none`)
- [ ] Relevant CI checks pass for the area touched (`go`, frontend, etc.)
