---
name: ao-status
description: >-
  Show what Orchestrator is doing on every host: what runs, what waits on
  the user, what is stuck or failed, which PRs are ready to merge, what one
  session did, and how much of each usage limit is left. Also the daily
  digest. Read-only. Use for "status", "what's running", "what's ready to
  merge", "anything stuck", "what is <session> doing", "usage", "how close
  am I to my limit". Not for "catch me up" or "why" (ao-orchestrator).
---
Read the ao-rules skill first, in every run, and follow it. Read-only: offer the next action, never take it here. Without an **Orchestrator hosts** note, run ao-setup first.

## Status
On every host: `session_list` with `active` true, and ao-answer "Find what's waiting" without the idle sessions.

Answer in at most 6 lines: first what needs the user, then what runs, then what is wrong, then one line per host with counts ("Laptop: 3 idle, 1 stopped"). Name a session only if it needs the user, runs or is wrong. Wrong means:
- `provisionState` `failed` (say `provisionError`), or an `error`;
- on a computer, `active` while its newest turn's `at` is over an hour old: say "long turn", not "stuck". Check this only for "anything stuck";
- a coding agent that `capabilities` shows as signed out while the user's sessions use it. Check this only for "anything stuck".

## Ready to merge
`pr_status` for each live worker. A PR is ready when `state` is open, it is no draft, `ci.state` is passing, `mergeability.state` is mergeable and `review.decision` is not `changes_requested`. Open review comments aren't in the answer, so say "looks ready". List each with its `htmlUrl` and offer ao-actions "Merge".

## One session
`session_get` and `session_read` with `limit` 2. Say in two or three lines what it was asked and how its reply ends. While it is `active`, say first what it works on now, then its last finished turn. A Cloud session doesn't list the request it works on now: say so, and don't show the last turn as the current work.

## Usage
Only when the user asks. Computers only: `usage` with `host` and `days` (7 unless the user says otherwise). Per login, by provider and plan, never by email: how full each limit is and when it resets (`limits.windows`), and tokens with the estimated cost (`costNanos` / 1,000,000,000 dollars). Say that a subscription isn't billed per token. Point out 80% or more.

## Digest
For the **Orchestrator daily digest** routine. Per host, what changed since the last digest:
- sessions that finished a turn (`session_read` with `limit` 2, also for a session that runs again) or stopped, one line each;
- PRs that became ready, merged or closed;
- what waits on the user.

Send nothing when all three are empty. Keep `<host>/<session> <activity> <at of the newest finished turn>` and `<host>/<session> <PR url> <state> <ready or not> <review decision>` lines in `/workspace/ao-bot/digest`; compare with them, then write the new ones. With no file yet, cover the last 24 hours. An open PR whose session ended: on Cloud, check it again with `pr_status`. On a computer it is no longer refreshed: say "last seen open" once and drop its line.
