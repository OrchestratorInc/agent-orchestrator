---
name: ao-event
description: >-
  Handle one Orchestrator event. Only for runs of the "Orchestrator events"
  webhook routine. Not for turning live events on (ao-setup "Live events") or
  for watching a session (ao-watch).
---
Read the ao-rules skill first, in every run, and follow it.

Orchestrator sends JSON: `id`, `type`, `title`, `body`, `sessionId`, `projectId`, `createdAt`, and for some events `requestId`, `prUrl` and `hostId`.

1. If `/workspace/ao-bot/events-seen` has the `id`, stop: it is a repeat. Else add it now.
2. Find the host: the computer in `host_list` whose `id` is `hostId`. Without `hostId`, it is Cloud.
3. In away mode, add `<host>/<session> <type> <prUrl> <title>: <body>` to `/workspace/ao-bot/held` and stop. Only a `needs_input` that is high risk goes on.
4. Do what the table says. A Cloud event has no `prUrl`: take the link from `pr_status`.

| `type` | Do |
|---|---|
| `needs_input` | ao-answer for this session only: find, show, then answer with the user's pick. With a `requestId`, show that request. Nothing waits any more, or it is in `shown.txt` already: send nothing |
| `agent_finished` | "A finished turn" |
| `agent_failed` | `session_get`. `provisionState` `failed`, or `title` ends with "could not start" or "stopped responding": say whether it could not start or stopped responding, and `provisionError` or `body` in plain words; the user fixes any cause and presses Retry in Orchestrator, or you start a new session after their yes. Never send it "try again". Else a turn failed: one line with `body`, or with how its newest turn ends (`session_read`), and offer to send "try again" |
| `agent_stopped` | `session_get`. `isTerminated` true: somebody ended it, so one line and no offer. Else say it stopped and that the user can resume it in Orchestrator |
| `ready_to_merge` | One line with `prUrl`. Offer ao-actions "Merge" |
| anything else | One line with `title`, what `body` adds and the PR link if there is one |

## A finished turn
`/workspace/ao-bot/relayed` has one line per session whose replies go to the user: `<host>/<session> <at>`, the `at` of the last turn you passed on. ao-actions adds a worker when it starts it, and ao-watch adds a watched session.

- No line for this session: send nothing. Its reply reaches the user another way (ao-orchestrator).
- Else take every turn newer than that `at` (`session_read`) that isn't `unfinished`. Send each one in two lines, oldest first. No newer turn: send nothing.
- Then replace the session's line, so that it keeps one: `f=/workspace/ao-bot/relayed; s="<host>/<session>"; grep -vF "$s " $f > $f.new; echo "$s <at>" >> $f.new; mv $f.new $f`.
- If the newest turn ends with a question to the user, show it as ao-answer does for a **reply**.
