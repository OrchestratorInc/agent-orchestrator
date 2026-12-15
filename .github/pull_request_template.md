Code changes: +<added> -<deleted>\
Tests: +<added> -<deleted>\
Others: +<added> -<deleted>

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

## Testing

- **Proof:** How you verified the change (commands, repro, temporary test, logs, or captures).
- **Tests kept:** Permanent CI tests added/updated and why they clear the `AGENTS.md` keep bar (write `none` when verification proof is enough).
- **Orchestrator V2 evals:** If this changes how the V2 orchestrator is woken, prompted or acts (`orchestratorevent/`, `prompt_v2.go`, report routing, follow-ups), paste the eval table and say whether each category stayed the same, went up or went down. Run it with `AO_ORCH_EVAL=1 go test ./evals/orchestrator -run TestOrchestratorEvals -timeout 3h` from `backend/` (see [`backend/evals/orchestrator/README.md`](https://github.com/OrchestratorInc/agent-orchestrator/blob/main/backend/evals/orchestrator/README.md)). Write `n/a` otherwise.

## Checklist

- [ ] Branched from `main` (or continuing an existing PR branch)
- [ ] One focused change; links the related issue when applicable
- [ ] Follows [AGENTS.md](https://github.com/OrchestratorInc/agent-orchestrator/blob/main/AGENTS.md) conventions and PR hygiene
- [ ] Before / After filled in; UI changes include screenshots or a recording
- [ ] Verification proof recorded; any permanent tests added clear the `AGENTS.md` keep bar (or `Tests kept: none`)
- [ ] V2 orchestrator changes: eval table pasted, no must-pass case failing, and `baseline.json` updated if scores went up
- [ ] Relevant CI checks pass for the area touched (`go`, frontend, etc.)
