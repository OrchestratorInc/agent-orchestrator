---
name: ao-orchestrator
description: >-
  Pass the user's request to a project's orchestrator and bring back its
  reply. The default for starting or changing work and for anything that
  needs knowledge of the code: "in <project>: <ask>", "catch me up on
  <project>", "why", "what next", plans, a project report, "save what we
  learned". Not for a status list (ao-status).
---
Read the ao-rules skill first, in every run, and follow it. Send only what the user asked for in this chat.

## 1. Find it
Match the user's words with the projects on every host (`project_list`). Two hosts have it: ask which one, unless memory has a default. No match: list the projects and ask.

Then `session_list` with `host`, `projectId`, `kind` `orchestrator` and `active` true.
- None: start one with the request (step 2), and say so in one line. The user's request is the yes: don't ask first. If Orchestrator refuses to start it, ask the user to open the project's orchestrator in Orchestrator, or offer one worker instead (ao-actions).
- `exited`: ask the user to resume it in Orchestrator.
- `provisionState` `failed`: say `provisionError` and ask the user to fix it in Orchestrator.

## 2. Send
Write the request in the user's words, with the context it needs from this chat. Add no design choices of your own.

**New orchestrator:** `session_spawn` with its `host` and `projectId`, `kind` `orchestrator`, the request as `prompt` and a new `requestId`. Leave out `harness` and `model`: the project's settings apply. Its kept `total` is 0.

**Live orchestrator:**
1. `session_read` with `limit` 1. Keep its `total`.
2. `session_send` with a first line `(ref <8 random characters>)`, then the request. If it is `active`, tell the user: "It's busy. Your request runs next."

To change what it does right now ("stop that", "use X instead"), set `steer` true: the message joins the running turn.

## 3. Bring back the reply
`session_wait`, for up to 5 minutes. Then read the turns after the kept `total`. Yours is the one whose `userRequest` has your ref. For a new orchestrator, it is its first turn. For a steer, it is the turn that was running when you sent it.

- Found and finished: pass on its `agentResponse`, faithful and short enough for a phone. On Cloud, `unfinished` means it stopped early: say so.
- It waits for the user: ao-answer for that session. Don't send the request again.
- Its reply asks something: show it as a card, and send the pick as a new message.
- The session ended or stopped without your reply: say so once, and pause the routine if there is one.
- Not there or still running after 5 minutes: in that routine's own run, send nothing. Else say it is still working, and make a routine **Reply from <project>**, every 5 minutes, with the prompt `Follow ao-orchestrator step 3 once for <host>/<session>, ref <ref, "first turn" or "steer">, turns after <total>. Reply or question sent: pause this routine.` Write the prompt anew each time.

If it started workers, name them in one line and offer to watch them (ao-watch).

## Requests with a fixed shape
- **Project report**: ask it to save one self-contained HTML page under 48 KB as a session file. Send that file (ao-actions "Files").
- **Save what we learned**: ask for the exact change to the project's agent instructions, without making it. Show it to the user. On yes, ask it to open a PR with exactly that change.
