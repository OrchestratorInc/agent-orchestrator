---
name: pr-description
description: Write or update a pull request description so a reviewer can decide whether to merge, ask a question or inspect the diff.
---

# Write for the merge decision

Assume the reader knows the product and has never seen the issue.
**Lead with one line of impact.** Who had what problem, what changes for
them, and how much does it matter? Scale or severity helps people prioritize.

Give readers enough to decide in 30 seconds. Often 60–100 words up front
will do. Give a harder decision the space it deserves.

- **Would you merge now?** Give your honest confidence and the strongest
  reason against. Separate the judgment call from regression risk. Even an
  obvious fix can be risky. What could break, for whom, and why? If you'd
  wait, name the question or check that would settle it.
- **Why this much code?** Explain the size in a line. What drives the diff,
  why does the fix reach that far, and where does behavior actually change?
  Flag extra scope, even when most lines are mechanical. For a small fix,
  “removing one override reuses the existing default” can be enough.
- **What proves it?** Give the decisive check and result in plain words,
  including failures and important gaps. Put uncertainty in the claim itself.
  “Visible effect unknown” is more useful than guessing from a class name.
  The old rule may already be gone. A test in a diff hasn't necessarily run.
  Missing proof means an incomplete draft.

Use counts when they explain review effort. Verify additions plus deletions
with `git diff --numstat <base>...HEAD` or the final PR file list. For example, in
[#12990](https://github.com/OrchestratorInc/agent-orchestrator/pull/12990),
“Why 15 files for a change to replies? The quote has to reach the running
agent and still appear in chat. Tests account for 103 of 269 changed
lines (38%) and generated API files for eight. Start in `ChatComposer.tsx`.”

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
  simulations. Attach sanitized media to the PR, never commit it.
- Keep permanent tests only for a realistic gap in existing checks where a
  regression would warrant a hotfix or have serious consequences. Say what
  they protect and why, or “Tests kept: none”.
- Public PRs use only public context. Describe security fixes as hardening
  without exploit steps. Omit private links, session IDs and personal data.
  In private repos, link an existing restricted session only if safe for
  that audience. Never change sharing to get a link.
- Check the published claims and attachments against the final diff. Preserve
  others' additions when updating.

## Examples adapted from public PRs

[Memory readings](https://github.com/OrchestratorInc/agent-orchestrator/pull/12926)

> **With 50 live chats, the median wait for memory usage fell below 100 ms.**
>
> | Linux, two runs | Before | After |
> | --- | --- | --- |
> | Median response time | 1.34–1.35 s | 84–88 ms |
> | Chats listed | 50 | 50 |
>
> I'd merge with high confidence. A stopped chat can linger for two seconds
> while the process list is cached. Killing a host dropped its row on the
> next fresh reading. One redundant process check goes away because the
> memory reader already filters dead hosts. No Mac or Windows timings.
> Five local suite failures also fail on main. Tests kept: none.

[Windows installer](https://github.com/OrchestratorInc/agent-orchestrator/pull/13012)

> **All 63 Windows attempts to install OpenCode failed in 14 days**, affecting
> 40 people. Winget dropped the package. Removing the two-line Windows
> override lets the existing npm plan take over.
>
> I'm sure the old plan is broken. I'd wait on the replacement. Are we willing
> to require Windows users to install npm first? I'd also want one real Windows
> install that confirms the app finds OpenCode afterward. Tests kept: none.
