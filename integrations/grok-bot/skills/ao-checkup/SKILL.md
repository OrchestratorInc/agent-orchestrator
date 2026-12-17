---
name: ao-checkup
description: >-
  Health check of Orchestrator on every host: long turns, sessions
  waiting too long,
  sessions that failed to start or stopped, and coding agents that aren't
  signed in. Use for "health", "checkup", "is Orchestrator ok", or the weekly
  health check routine.
---
Follow the ao-rules skill. Read-only. Run on every host, in parallel.

## 1. Sessions
`session_list` with `active` true (follow `nextCursor`). Count:
- **Waiting over a day** (computers): `waiting_input` or `blocked`, and the newest turn's `at` (`session_read` with `limit` 1) is over 24 hours old.
- **Long turn** (computers): `active`, and the newest turn started over an hour ago (its `at`).

On Cloud, `session_read` lists only finished turns, so these two checks can't tell there.
- **Failed setup**: `provisionState` `failed`; `provisionError` says why.
- **Failed start**: an `error` on the session.
- **Exited**: `activity` `exited`.

## 2. Coding agents
`capabilities` lists the installed agents (on Cloud, its default coding connections) with `authStatus`. Mention one whose `authStatus` says it isn't signed in or isn't valid only if the user's sessions use it.

## 3. Report
One line per host with what you found. Suggest fixes, apply none: a waiting session goes to ao-answer; a long turn can be read (ao-status) or interrupted (ao-actions); a failed setup or start is fixed in Orchestrator; a sign-in is fixed in Orchestrator on that computer, or in Orchestrator Cloud's settings. Memory, disk and CPU of the computer itself aren't visible from here: the user checks them in Orchestrator.

## Weekly health check
Only when the user asks for it: Mondays at 9:30, runs this and sends a message only when something needs attention.
