---
name: ao-watch
description: >-
  Watch an Orchestrator session and its PRs and message the user when it
  finishes, needs them, stalls, ends, or its checks or review change. Use for
  "ping me when <session> finishes", "watch <session>", "tell me when CI
  passes on <PR>", "let me know when it's done", "keep an eye on it overnight".
---
Follow the ao-rules skill. A watch is a routine you create only when the user asks for one. It reports; it never answers or acts for the user.

With live events on (ao-setup "Event webhook"), questions, finished turns and stopped agents of sessions this bot started already reach chat the moment they happen. A watch still adds stalls and PR check changes, and covers sessions the user started.

## The check
1. `session_get` for the session. Not found: the state is `gone`.
2. `session_read` with `limit` 1: keep `total` and the newest turn's `at`.
3. `pr_status`: per PR, `#<number> ci=<ci.state> review=<review.decision>`.

The state is `ended` when `isTerminated`, `stalled` when, on a computer, `activity` is `active` and the newest turn's `at` is over an hour old (Cloud's `session_read` lists only finished turns), and the `activity` otherwise, plus `turns` (the `total`) and the sorted PR lines. Compare it with `/workspace/ao-bot/watch-<name>.json` on the box. No file: this is the first check. A tool error: the host can't be reached; change nothing.

Once you sent what changed, or there was nothing to send, write the new state to that file. If sending failed, leave the file: the next check reports the same change again.

A PR by URL: find the session that owns it (`pr_status` of the live workers on that host) and watch that session.

## Start a watch
1. Find the session (`<host>/<id>`) and run the check once now. Write the state. If `/workspace/ao-bot/relayed` has no line for it, add one with the `at` of its newest turn without `unfinished`, so ao-event relays every turn after it. Tell the user the current state in one line.
2. Create a routine every 10 minutes (5 if they say "soon") with the prompt below filled in. Give each watch its own name and state file.
3. Reply in one line: what you watch, how often, and the state now.

A watch runs until the user stops it, unless they gave an end. When the work is done, say so and offer to stop it.

### Routine prompt
```
Watch <host>/<session id> (<name>). Follow ao-rules and ao-watch.
Run ao-watch "The check" for <host>, <session id>, <name>.
- First check, or no change: send nothing.
- changed to idle, or turns went up while idle (a turn started and ended between checks): "<session> finished", two lines from its last reply, offer its files (ao-actions) and to stop this watch. Skip it if an event already reported this finish.
- changed to waiting_input or blocked: run ao-answer for that session.
- changed to stalled: one line with the end of its last reply. Don't interrupt it.
- changed to exited, ended or gone, or a PR's ci or review changed: one line each. ci=failing: offer to ask the session's orchestrator to fix it.
- Host can't be reached: tell the user once, then check quietly until it is back.
- Then write the new state, as ao-watch "The check" says.
```

## Stop
"Stop watching <x>": delete that routine and its state file. "Stop all watches": list them first, then delete after a yes.
