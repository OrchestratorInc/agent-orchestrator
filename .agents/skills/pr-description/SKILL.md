---
name: pr-description
description: Write or update a pull request description so a reviewer can decide whether to merge, ask a question or inspect the diff.
---

# Write for the merge decision

Picture a teammate scanning a long queue of PRs. They know the product,
but they missed the conversation that led to this change. They haven't
read the issue or opened the diff.

**Their first decision is whether this deserves attention now.** Lead with
the impact in one line. Give them enough context to tell what happens
today and what would change if they merged. Either can come first.

**What prompted this PR?** Tell that story in the first few lines. If
someone raised it, say who and what they ran into or asked for. A role
like “a maintainer” is often enough. If a check, investigation or design
review surfaced it, describe the observation that led to the work.
Link a shareable source when useful. If the origin is unclear, stick to
what you know. Keep private details out.

**Assume they stop after the first few lines.** Could they explain to a
teammate who’s affected, why the change matters and what might give them
pause? Use the rest to back it up and help them decide whether to merge.
The [examples](examples.md) show different ways to do this.

- **Would you merge now?** Give your honest confidence and the strongest
  reason against. Separate the judgment call from regression risk. Even an
  obvious fix can be risky. What could break, for whom, and why? If you'd
  wait, name the question or check that would settle it.
- **Why this much code?** Explain the size in a line. What drives the diff,
  why does the fix reach that far, and where does behavior actually change?
  Flag extra scope, even when most lines are mechanical. For a small fix,
  “removing one override reuses the existing default” can be enough.
- **What proves it?** Give the decisive check and result in plain words,
  including failures and important gaps. Distinguish what you observed
  from what you expect. Missing proof means an incomplete draft.

Use counts when they explain review effort. Verify additions plus deletions
with `git diff --numstat <base>...HEAD` or the final PR file list.

Choose your own form. A table, image or measurement can replace paragraphs.
Anticipate the follow-up. What still works? What bounds disk growth?
Will older clients break? Keep blockers, rollout order and irreversible costs up front.

For someone with two minutes, add whatever helps them go deeper, such as
design choices, omissions, a diagram or where to start reading. Collapse
long notes with `<details>`.

## Evidence and privacy

- Every change needs proof. UI changes need before and after images for each
  changed state. Match viewport, theme and data on base and head. Caption
  where to look, zoom subtle differences and add video for motion. Label
  simulations. Attach sanitized media to the PR, never commit it or register
  it as an artifact: `gh pr create` and `gh pr edit` take `--attach <file>`
  (`gh` 2.99 or newer). With an older `gh`, link it from a separate
  `<pr-branch>-assets` branch.
- Keep permanent tests only for a realistic gap in existing checks where a
  regression would warrant a hotfix or have serious consequences. Say what
  they protect and why, or “Tests kept: none”.
- Public PRs use only public context. Describe security fixes as hardening
  without exploit steps. Omit private links, session IDs and personal data.
  In private repos, link an existing restricted session only if safe for
  that audience. Never change sharing to get a link.
- Check the published claims and attachments against the final diff. Preserve
  others' additions when updating.
