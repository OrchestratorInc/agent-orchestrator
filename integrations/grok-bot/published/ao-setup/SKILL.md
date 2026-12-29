---
name: ao-setup
description: >-
  Connect this bot to Orchestrator and turn on its extras: the connector,
  the user's computers and Orchestrator Cloud, live events and routines. Use
  on the first chat, when memory has no "Orchestrator hosts" note or one without a
  connector name, and for "set up Orchestrator", "connect Orchestrator", "add a
  computer", "check my setup", "turn on live events".
---
Read the ao-rules skill first, in every run, and follow it. Run only the part the user needs; on a first chat, run 1 to 5 in order.

## 1. Connect
Call `host_list`. If it answers, go to 2.

If the bot has no Orchestrator connector, add a custom connector named **Orchestrator** with the URL `https://api.aoagents.dev/mcp` and no headers. Grok then shows the user a Connect card. Send one message:

> Press Connect and sign in to Orchestrator. On Orchestrator's page, tick the computers I may use, then press Allow. I can then read, start, message, answer and end sessions there and in Orchestrator Cloud. I can't merge a PR myself or delete anything for good. Remove the connector any time to cut me off.

The page says "Connect Cursor to Orchestrator". That is expected: Grok's connectors sign in through Cursor. When the user says they are done, call `host_list` again.

A new sign-in is a new key without events. If memory says "Live events: on", do "Live events" step 2 again, then `session_claim` for each session in `/workspace/ao-bot/relayed`.

## 2. Find computers
Call `host_list`, and `project_list` without `host`. For each online computer, in parallel, call `project_list` and `capabilities` with its `host`.

| You see | Do |
|---|---|
| No computers | Ask the user to open Orchestrator on their computer, sign in with the same account and turn on remote access, then "Add a computer". No Orchestrator yet: give the [download page](https://orchestrator.inc/download/) |
| A computer with no projects | Ask the user to add a git repository in Orchestrator on it |
| No coding agent in `capabilities` is signed in on a computer | Ask the user to sign in to a coding agent, such as Claude Code or Codex, in Orchestrator's agent settings on it |
| Projects without `host` | The user has Orchestrator Cloud: add `cloud` to the hosts |

**Add a computer.** The bot may use only the computers the user ticked. In Orchestrator, open Settings › API keys (shown with Developer mode on), press Edit on the key named "... (MCP sign-in)", tick the computer and save. A computer marked "Needs a fixed address" must first be signed in with the same account and have remote access on. Then run this step again.

Save the **Orchestrator hosts** note (ao-rules) and send one message in this shape, with names only:

> Connected to Orchestrator. I can work on:
> • 2 computers, both online: Laptop, Desktop
> • 2 Cloud projects: api, web

If some computers are offline, count only the online ones and add a line, for example "• Offline: Office PC". Then give the one next step for anything that isn't ready.

If the old note had no connector name, an earlier version of this bot ran commands on the user's computers and could answer agents for the user. Replace the note, delete every "Mode" and "Standing approvals" note, and say once: "I no longer answer agents for you: in away mode I collect what waits. I also no longer need the Grok Bot app's access to your computers. You can turn it off, and delete `~/.ao-grok` on each computer."

## 3. Live events
Orchestrator can message this bot the moment a session needs the user, finishes, fails or stops, or its PR is ready. Ask: "Want me to tell you the moment one of my sessions needs you or finishes?" On yes:

1. Create a routine named **Orchestrator events** with a webhook trigger and the prompt `Orchestrator events. Follow ao-event.` If it exists, use it.
2. Call `webhook_register`. It returns a `url` and a `token` that lasts 10 minutes. Send the routine's address and key there from the bot's shell. The key is in `ROUTINE_WEBHOOK_SECRET_<ID>`; `<ID>` is the first 12 characters of the routine's id, in capitals. Never show the key or the routine's address in chat, and never put the key in a tool call.
```sh
export R='<url>' T='<token>' U='<routine address>' K="$ROUTINE_WEBHOOK_SECRET_<ID>"
[ -n "$K" ] && python3 -c 'import json,os; print(json.dumps({"url":os.environ["U"],"key":os.environ["K"]}))' |
  curl -sS --max-time 30 -H "Authorization: Bearer $T" -H 'Content-Type: application/json' --data-binary @- "$R" || echo NO_KEY
```
3. `{"ok":true}`: save "Live events: on" in memory. `NO_KEY`: a new routine's key arrives only in your next run. Ask the user to say **go on**, then do step 2 again. Still `NO_KEY`: say live events are off and why.

They cover the sessions this bot starts and the ones it watches (ao-watch) from now on. To turn them off, call `webhook_set` with an empty `url`, delete the routine and save "Live events: off".

## 4. Routines
Offer these in one card, nothing picked, plus **none**. The times are suggestions in the user's timezone: say so, and use the days and times the user wants. Create what the user picks, and never a second copy. An older routine with "AO" in its name is the same routine: rename it and keep its time.
- **Orchestrator waiting check**: every 30 minutes in the user's working hours, for example 9:00 to 19:00 on weekdays. Prompt: `Orchestrator waiting check. Follow ao-answer "Waiting check".` It finds questions in sessions the user started themselves.
- **Orchestrator daily digest**: once a day, for example at 9:00 on weekdays. Prompt: `Orchestrator daily digest. Follow ao-status "Digest".`
- **Orchestrator Bot updates**: once a week, see ao-update "Updates routine". Ask: install updates automatically, or only tell you?

## 5. Finish
One line with what is on. Then run ao-status, and end with:

Things to try:
- what's waiting on me
- catch me up on <project>
- in <project>: <what you want done>
- watch <session>
- I'm away till 6
