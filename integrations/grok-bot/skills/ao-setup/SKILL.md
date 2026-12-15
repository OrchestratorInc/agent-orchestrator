---
name: ao-setup
description: >-
  First run of Orchestrator Bot: add the Orchestrator connector so the user
  can sign in and pick the computers this bot may use, find their computers
  and Orchestrator Cloud, get an empty computer ready, connect live events,
  and turn on routines. Use on the first chat, when memory has no "AO hosts"
  note or still has one from an earlier version, or when the user says "set
  up AO", "connect Orchestrator", "add a computer", "check my AO setup" or
  "turn on live events".
---
Follow the ao-rules skill. Nothing changes on the user's computers until the user says yes.

Open with one line: "Give me a minute to connect to Orchestrator."

## 1. Connect
Call `host_list`. If it answers, the connector is there: go to step 2. If the bot has no Orchestrator connector, add a custom connector named **Orchestrator** with the server URL `https://api.aoagents.dev/mcp` and no headers. It signs in with OAuth, so Grok shows the user a Connect card.

Send the user one message: "Press Connect and sign in to Orchestrator. On Orchestrator's page, tick the computers I may use, then press Allow. I'll be able to read, start, message and answer sessions on those computers and in Orchestrator Cloud. I can't merge a PR myself or delete anything for good. Remove the connector any time to cut me off." The page says "Connect Cursor to Orchestrator": Grok's connectors sign in through Cursor, so that is expected.

When the user says they're done, call `host_list` again. Still no answer: say so and offer to start again.

## 2. Find computers
Call `host_list`, and `project_list` without `host`. For each computer that is online, in parallel: `project_list` and `session_list` with its `host`.

| You see | Next step |
|---|---|
| `host_list` is empty | No computer was ticked, or none has remote access. "On the computer that runs Orchestrator, open it, sign in to the same account and turn on remote access." Then "Add a computer" below. No Orchestrator yet: give the [download page](https://orchestrator.inc/download/) |
| A computer `offline` | It is asleep, off or remote access is off. Say so once |
| A computer with no projects | Offer "First run" |
| `project_list` without `host` lists projects | The user has Orchestrator Cloud. Add `cloud` to the hosts |

**check again** runs this step again.

**Add a computer.** The computers this bot may use are the ones ticked when the user pressed Allow. To add one: in Orchestrator, Settings › API keys (shown with Developer mode on), press Edit on the key named "... (MCP sign-in)", tick the computer and save. Then say **check again**. A computer marked "Needs a fixed address" can't be ticked yet: on it, sign in to Orchestrator with the same account and turn on remote access, then edit the key again.

An **AO hosts** note without a connector name is from an earlier version: replace it with the names from `host_list`. Earlier versions also left files the user can delete: `~/.ao-grok` on their computers, and `/workspace/ao-bot/bin` with its sign-in on the box. On a yes, sign the box out and remove that copy: `/workspace/ao-bot/bin/ao logout && rm -rf /workspace/ao-bot/bin /workspace/ao-bot/login.log`. If `ao logout` fails, show its error and keep the files, so the user can try again.

## 3. First run
Gets a computer ready: a coding agent, a project and the first orchestrator.

1. **A coding agent.** `capabilities` with that `host`. Show the agents whose `authStatus` says they are signed in. If several are, ask which one should do the work. None: ask the user to open Orchestrator on that computer and sign in to Claude Code or Codex in its agent settings, then say **check again**.
2. **A project.** Adding a project isn't possible from here. Ask the user to add a git repository in Orchestrator on that computer, then say **check again**. Then `project_list` with that `host` and go on with step 3 for the new project.
3. **The first orchestrator.** Ask: "Want me to start the orchestrator for <project>? Tell me what you'd like done first, or I'll ask it to look around the repo and suggest a first task." On yes, run ao-orchestrator with that request.

## 4. Report and ask once
One short message with names only: no ids, addresses or session counts. Use this shape:

> Connected to Orchestrator. I can work on:
> • 3 computers, all online: MacBook Air, MacBook Pro, Mac mini
> • 2 Cloud projects: api, web

If some computers are offline, count only the online ones on the computers line and add one more line that names the others, for example "• Offline: Office PC". Add the one next step for any computer that isn't ready. Then: "Reply **yes** and I'll save these as your AO hosts." On yes, save the **AO hosts** note (ao-rules "AO hosts").

## 5. Event webhook (optional)
Orchestrator can message this bot the moment a session it started or took over needs the user, finishes, fails or stops, or its PR changes. Ask: "Want me to hear the moment one of my sessions needs you, finishes or fails?" On yes, do all of it yourself:

1. Create a routine named **Orchestrator events** with a webhook trigger and this prompt: `Orchestrator events. Follow ao-event.` If it exists, reuse it and set its prompt to that.
2. Call `webhook_register`. It returns a `url`, a `token` and when the token expires (10 minutes). Then send the routine's URL and key from the box. The key is in `ROUTINE_WEBHOOK_SECRET_<ID>`, where `<ID>` is the first 12 characters of the routine's id in capitals. The key lets anyone run the routine: never print it or put it in chat or a tool call. Keep the URL out of chat.
```sh
f(){ export R='<url from webhook_register>' T='<token>' U='<routine URL>' K="$ROUTINE_WEBHOOK_SECRET_<ID>"; [ -n "$K" ] || { echo NO_KEY; return 1; }
  python3 -c 'import json,os; print(json.dumps({"url":os.environ["U"],"key":os.environ["K"]}))' |
  curl -sS --max-time 30 -X POST -H "Authorization: Bearer $T" -H 'Content-Type: application/json' --data-binary @- "$R"; echo; }; f
```
`{"ok":true}` means it is set. Only then, if a routine named **AO events to chat** exists, delete it and tell the user: an earlier version made it, and it got events for every session on their computers; live events now cover only sessions this bot starts or takes over (step 3). An expired token: call `webhook_register` again. `NO_KEY`: check the routine's id. A routine you just created gets its key only in your next run: ask the user to say **go on**, then do step 2 again. Still missing then: skip live events and say so. Any other error: relay it.
3. Only after `{"ok":true}`, save "Live events: on" in memory. It covers sessions this bot starts or takes over (`session_claim`, only when the user asks), on Cloud and the ticked computers. Sessions the user starts themselves send no events here: the **AO waiting check** routine (step 6) finds what they wait on, though not when they finish, fail or change a PR, so offer it too.
4. To turn live events off later, delete the **Orchestrator events** routine and save "Live events: off".

## 6. Mode and routines
1. Save **Mode: default** in memory (ao-rules "Decisions"). Say in one line that away mode exists: "Say 'I'm away till 6' and I'll collect what needs you into one summary."
2. Offer the routines in one multi-select card, nothing pre-selected, plus **none**:
   - **AO waiting check**: every 30 minutes, 9:00 to 19:00 on weekdays. Runs ao-answer "Find what's waiting" and messages only when something new is waiting.
   - **AO daily digest**: weekdays at 9:00. Runs ao-status "Digest".
   - **Orchestrator Bot updates**: Mondays at 10:00. Runs ao-update "Weekly update run". Ask once whether updates install automatically or only notify; save the answer as ao-update "Update mode" describes.
   Create the picked routines, then save "Routines on: <names>" in memory. Never create a second copy.

## 7. Finish
One line: the hosts saved, the mode and the routines on. Then run ao-status as a first look, then:

Things to try:
- what's waiting on me
- catch me up on <project>
- in <project>: <what you want done>
- I'm away till 6
- what's ready to merge
- check the proof on <session>'s PR
