---
name: pr-description
description: Write and maintain pull request descriptions in this repository, including the required change-count header, the impact line, the before-and-after section, and screenshots or recordings for visible changes.
---

# PR description

Use the section order in `.github/pull_request_template.md`: change-count header,
Impact, What, Why, Before / After, How, Site impact, Testing, Checklist. Preserve the
rest of an existing PR description when updating it.

## Change-count header

Begin every PR description with these three lines, using Markdown hard line breaks
so each renders separately:

```text
Code changes: +<added> -<deleted>
Tests: +<added> -<deleted>
Others: +<added> -<deleted>
```

Calculate the numbers from the net diff against the PR's actual base. For a local
branch, use `git diff --numstat <base>...<head>`. After pushing, prefer GitHub's
per-file additions and deletions. Recalculate after the final push rather than
summing commit churn or estimating counts.

Count every changed file exactly once:

- **Code changes:** handwritten implementation, including SQL, migrations, styles,
  and executable scripts.
- **Tests:** test code, fixtures, snapshots, and test-only helpers.
- **Others:** generated or vendored files, lockfiles, documentation, configuration,
  and assets. Generated output belongs here even when it contains source code.

Show `+0 -0` for empty categories. Binary files have no line count; mention their
count separately when present. Add a brief qualifier when useful, such as
`Others: +11 -0 (generated sqlc)`.

## Impact

Right after the counts, say in one to three sentences what gets better, by how
much, and what it costs. A reader who stops there should know whether the PR is
worth merging.

```markdown
**Impact:** Settings opens in 0.2 s instead of 1.5 s with 500 sessions. It uses 3 MB more memory.
```

- Give the result, not the method: "Settings opens in 0.2 s", not "caches the
  session list".
- Use measured numbers with units, before and after. If nobody measured it, say
  what changes for people without a number, and never estimate one silently.
- Name the cost or risk when there is one: money, memory, slower paths, manual steps.
- For a fix, say who hit the problem and what happens now. With no user-visible
  effect, say so and give the reason for the change in a few words.

## Before / After

Every PR has a `## Before / After` section with a two-column table, one row per
behavior that changed:

```markdown
| Before | After |
| --- | --- |
| ![Before: empty model list](before.png) | ![After: list filtered to six models](after.png) |
| `ao session ls` exits 1 when a project has no sessions | Prints `No sessions` and exits 0 |
```

- **UI changes** need a screenshot of each changed state, before and after. Use a
  short recording for flows, animations, focus or keyboard behavior, and timing.
- **Non-visual changes** compare observable behavior: command output, API
  responses, errors, logs, or measured numbers with their units.
- **No user-visible change:** write `No user-visible change` and one line saying why,
  such as an internal refactor or a test-only change.

Capture both sides with the same screen, viewport, theme, and data so they compare directly. Take the before capture from the PR's base branch. For renderer UI changes, use `npm run web:capture` in `frontend/` by default (auto-picks a free port, applies the Rosé Pine dark theme at `1440x900`, and supports PNG screenshots and CDP-screencast GIFs without launching Electron). Fall back to the `ao-desktop-dev` skill only when the change needs real Electron, native OS chrome, `WebContentsView`, a live PTY, or live daemon mutations.

Screenshots and GIFs go in the table. GitHub renders a video player only for a
bare attachment URL on its own line, so put MP4 or MOV recordings on their own
line below the table, with one line saying what they show.

Never commit screenshots or recordings to the repository. Attach them in the PR
description, or in a PR comment when the description gets long. If you cannot
upload, give the capture file paths to the person who will attach them. Remove
secrets, tokens, and personal data from every capture.

## Verify

After creating or updating the PR, read the published description and verify that:

- its opening lines match the current GitHub diff counts and required order;
- the impact line still matches the final change and the numbers below it;
- every image and recording in Before / After, or in a PR comment, loads.
- Site impact says `none`, or lists the docs pages updated in this PR and the
  orchestrator.inc pages that need a change (with the facts that changed), and one
  PR comment tags @somewherelostt and @illegalcall with that list (see `AGENTS.md`,
  "Docs and orchestrator.inc pages").
