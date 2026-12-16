---
name: ao-status
description: >-
  What Orchestrator is doing on every host: which sessions are running,
  waiting on the user, idle or exited, which PRs are ready to merge or got a
  review, and a daily digest. Read-only. Use for "status", "what's running",
  "what's waiting on me", "what's ready to merge", "anything stuck", and the
  AO daily digest routine.
---
Follow the ao-rules skill. Read-only. It keeps its own seen lists in `/workspace/ao-bot/` on the box. Run on every host in the **AO hosts** note, in parallel. If memory has no **AO hosts** note, run ao-setup first.

## 1. Sessions
`session_list` with `active` true (follow `nextCursor`). Say `active` as running (unless ao-answer finds it waiting), `waiting_input` and `blocked` as waiting on you, `idle` as idle, `exited` as stopped.

For what's waiting on the user, run ao-answer "Find what's waiting". Group by host, then by project.

Keep the reply short enough for a phone, at most 6 lines: first what needs the user, then what's running, then one line per host with counts (for example "Pro: 25 idle, 9 exited"). Name a session only when it needs the user or is running. Leave out idle orchestrators, PR numbers and exited sessions unless asked. Report what you saw; don't guess why.

## 2. PRs and reviews
For "what's ready to merge", PR news and the digest: `pr_status` for each live worker on the host.
- **Ready to merge**: `state` open, `ci.state` passing, `review.decision` approved, and `mergeability.state` mergeable. List these with the `htmlUrl`, and offer the merge (ao-actions "Merge"; needs the user's yes per PR). Offer ao-proof first when the PR changes what users see.
- **News**: a PR that merged, closed, or got a new review decision since last time. Keep `<session> <htmlUrl> <state> <review.decision>` per PR in `/workspace/ao-bot/seen-prs-<host>` and report a PR only when the line for its `htmlUrl` changed. A line still `open` whose session has ended: `pr_status` that session again and report a change. Still `open`: on Cloud, keep the line and check again next time. A computer stops refreshing a PR when its session ends, so there give the link once, say "last seen open", and drop the line. For "show all news", ignore the seen list.

## 3. One session in detail
For "what is <session> doing": find it (ask which host if the id is on two), then `session_read` with `limit` 1. Summarise what it was asked and the end of its reply in two or three lines. For "catch me up on <project>", ask the project's orchestrator instead (ao-orchestrator).

## Digest
The **AO daily digest** routine runs this skill. Per host: what finished since the last digest (idle sessions whose newest turn's `at`, from `session_read` with `limit` 1, differs from last time), what's waiting on the user, what's ready to merge, PR news, and sessions that exited since (`exited`, and their line below changed). Skip quiet projects. Send nothing if nothing happened and nothing is waiting. Keep `<session id> <activity> <at>` per idle or exited session in `/workspace/ao-bot/last-digest-<host>`; a running session keeps its old line.
