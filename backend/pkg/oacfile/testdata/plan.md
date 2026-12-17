### AO plan for `oac:platform`

**Plan: 1 to add, 3 to change, 1 to replace, 1 to destroy, 1 to adopt, 1 to release.**

```diff
~ image api-dev
    + setup[2]: "docker compose pull postgres:17"
    # builds api-dev@4 for sizes large, default in a throwaway VM
~ computer qa-box
    ~ image_version: 3 -> 4
    ~ max_sessions: 2 -> 3
    # image moves at next wake from deep sleep or ao hosts rebuild; /workspace kept
+ computer lab (large, desktop, 3 sessions, sleep 30m / 3d)
-/+ project docs
    ~ repo: "github.com/acme/docs" -> "github.com/acme/handbook" (forces replacement)
~ automation nightly
    ~ prompt: (sealed) -> (sealed)
adopt computer scratch
release computer old-box (kept, no longer managed by oac:platform)
- image legacy
= project api (unchanged)
```

#### Drift since the last apply

Applying puts back what the file says.

```
~ computer qa-box
    max_sessions: 3 -> 2 (by sam@acme.dev at 2026-12-13 10:42 UTC via cli)
```

#### Not managed by this file

- `computer.scratch`, created by pritom@acme.dev on 2026-12-13 (ao adopt computer scratch)

#### Secrets (names only)

- `secret.api.STRIPE_TEST_KEY`: missing (set its value in AO: project api &gt; Environment)

#### Warnings

- line 40:14: warning: UNKNOWN_PROJECT: computers.lab.project: names project.web, which this file does not declare

Plan `pln_01JF3K8Q2Z6X0M4R7T9V1W3Y5A`, file `sha256:9b1e`, base revision 118, expires 2026-12-22 10:02 UTC. Apply exactly this plan with `ao apply pln_01JF3K8Q2Z6X0M4R7T9V1W3Y5A`.
