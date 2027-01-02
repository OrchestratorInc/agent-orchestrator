---
name: ao-watch
description: >-
  Follow one Orchestrator session or PR and tell the user when it finishes,
  needs them, fails or becomes ready to merge. Use for "watch <session>",
  "ping me when <session> is done", "tell me when CI passes on <PR>", "stop
  watching". Not for one look now (ao-status).
---
Read the ao-rules skill first, in every run, and follow it. For a PR, find the session that owns it with `pr_status` and watch that session.

## Start
1. `session_get` and `session_read` with `limit` 1. If the session already waits, finished or stopped, say so first.
2. Add `<host>/<session> <at>` to `/workspace/ao-bot/relayed` if it has no line there, with the `at` of the newest turn that isn't `unfinished` (or `0`).
3. If memory says "Live events: on", call `session_claim`. Its events now come to this chat, and no routine is needed. If `ownerName` names another bot, ask first: a session sends its events to one bot only.
4. Make a routine only if live events are off, or the user wants to hear about CI or a turn that takes too long, which have no event. First save the state now, as in "Check". Name the routine **Watch <host>/<session>**, every 10 minutes, with the prompt `Watch <host>/<session>. Follow ao-watch "Check".`
5. Say in one line what you watch and its state now.

## Check
For a watch routine. In away mode, stop here: the change is told after it. Compare with `/workspace/ao-bot/watch-<host>-<session>`, tell the news, then write the new state: `activity`, `isTerminated`, `ci.state` and `review.decision` per PR, and the `at` of a turn you called long.
- New finished turns: ao-event "A finished turn".
- `waiting_input` or `blocked`: ao-answer "Waiting check" for this session.
- It stopped or ended, or a PR's CI or review changed: one line. CI failed: offer to ask the session to fix it.
- `active` on a computer, and the newest turn's `at` is over an hour old: say once "long turn".
- No change: send nothing. No file yet: only write it.

## Stop
When the user says stop, or when the session ended: delete its routine (pause it, in a routine run) and its `watch-` file. If the bot didn't start the session, also delete its line in `relayed`, and if this watch claimed it, call `session_claim` with `release` true.
