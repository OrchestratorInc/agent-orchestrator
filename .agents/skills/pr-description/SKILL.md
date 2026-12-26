---
name: pr-description
description: Write and update pull request descriptions in the short format all Orchestrator repositories share, so a person can judge a PR in about a minute. Use whenever you open a PR or edit its description.
---

# PR description

Fill in `.github/pull_request_template.md`, keeping its order and names.
Everything above Notes should take a minute to read: about 150 words, not
counting the table and images. Use plain words and put results before methods.
No checklist, praise, empty sections, or section that repeats another.

- **Impact:** one to three sentences on what was wrong or missing, what happens
  now, and for whom. Use measured numbers with units; never estimate silently.
- **Before / after table:** required, one row per changed behavior.
  - UI: a screenshot of each changed state, or a recording for flows and timing.
    Capture both sides with the same viewport, theme and data, the before from
    the base branch. MP4 and MOV go on their own line below the table.
  - Anything else: output, errors or numbers. If nothing shows, replace the
    table with `No user-visible change` and the reason.
  - Attach captures to the PR, never commit them, and remove secrets and
    personal data. If you cannot upload, give the file paths to someone who can.
- **Merge friction:** the higher of regression risk and subjectivity (Objective
  is Low, Partly subjective is Medium, Subjective is High), unless you say why not.
  - **Regression risk:** why, what could break, and how to undo it if a plain
    revert is not enough (migration, deploy order).
  - **Objective** is a bug, a measured gain or a security hole nobody would argue
    with. **Subjective** is taste, a product choice or a trade-off: name the
    choice the reviewer is making.
  - **Why not merge:** the strongest honest reason, including costs and open
    findings. Write `nothing known` only when that is true.
- **Testing:** what ran and the result, one line each, then what was not tested.
  Give permanent tests one line: what they protect, or `Tests kept: none`.
- **Notes:** optional. Merge order, decisions, omissions, where to start reading.
  Longer detail goes in a collapsed `<details>` block.
- **Size:** the last line, even without Notes; tool footers go after it. Count the
  net diff against the PR's base. Generated files, lockfiles, docs, config and
  assets are `other`.

In a public repository, describe a security fix as hardening, without exploit steps.

## Example

Adapted from [#13012](https://github.com/OrchestratorInc/agent-orchestrator/pull/13012):

```markdown
**Impact: Medium.** OpenCode can be installed on Windows again. winget removed the package, so all 63 installs in the last 14 days failed, for 40 users. Windows now uses npm, like other platforms.

| Before | After |
| --- | --- |
| `winget install --id SST.opencode`: no package found | `npm install -g opencode-ai@latest` |

## Merge friction: Low

- **Regression risk: Low.** Only OpenCode's Windows install plan changes, and the old one always failed. A plain revert undoes it.
- **Objective.** The old install could not succeed.
- **Why merge:** Every Windows user who picks OpenCode hits this.
- **Why not merge:** People without npm must install it first; they now see "npm was not found on PATH".

## Testing

- Telemetry, 14 days: 0 of 63 winget installs succeeded.
- Not tested: an install on a real Windows machine.
- Tests kept: none.

Size: code +0 -2, tests +0 -0, other +0 -0
```

## After publishing

Read the published description. Check that images load, and that the claims and
size match the final diff. When updating, keep text that bots or other people added.
