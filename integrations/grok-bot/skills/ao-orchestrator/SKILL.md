---
name: ao-orchestrator
description: >-
  Talk to a project's Orchestrator orchestrator: pass the user's request to it,
  wait for its reply and relay it. The default route for starting or changing
  work, "catch me up", "why", "what next" and plans. Use for "in <project>:
  <ask>", "tell the orchestrator ...", "catch me up on <project>", "start work
  on ...".
---
Follow the ao-rules skill ("Who does what: orchestrator first"). Sending a message is a write: do it only for what the user asked in this turn.

## 1. Pick the host and project
Match the user's words against project names and ids on every host (`project_list`). One match: use it. The same project on two hosts: ask which, unless the user named one or memory has a default for that project. No match: list the projects and ask.

## 2. Find the orchestrator
`session_list` with `host`, `projectId`, `kind` `orchestrator` and `active` true.
- One session: that is the orchestrator. `activity` `active` means it is busy.
- `exited`: its agent stopped. Ask the user to resume it in Orchestrator, then say **try again**. Stop.
- `provisionState` `failed`: Orchestrator could not create its workspace. Tell the user `provisionError` in plain words and ask them to fix it in Orchestrator. Stop.
- None: ask "There's no orchestrator in <project> on <host>. Start one with your request?" On yes, go to step 3 "Start".

## 3. Send
Write the message as the user's request in their words, plus only the context from this chat the orchestrator needs. Don't add your own design choices.

**Start** (no orchestrator yet): `session_spawn` with `host`, `projectId`, `kind` `orchestrator`, the message as `prompt`, and a new `requestId` you keep for this request. Its first turn is the request: go to step 4 with boundary 0. An error: relay it and stop. Never start it again on your own; only when the user checked Orchestrator and asks you to.

**Send** (orchestrator exists):
1. Add a last line `(ref <8 random hex characters>)`. It makes your message unlike any earlier one, even the same words.
2. `session_read` with `limit` 1. Keep its `total` as the boundary: your reply is in a turn after it.
3. `session_send` with the message. A busy orchestrator gets it after its current turn: tell the user "The orchestrator is busy with <what its last turn is about>. Your request is queued and runs next."

To change what it is doing right now ("stop that", "use X instead"), set `steer` true.

## 4. The reply
Call `session_wait` for the orchestrator, again after each `timedOut`, for up to 5 minutes. Then read the turns after the boundary with `session_read` (`limit` = `total` now minus the boundary, at most 50 a page, newest first). Take the one whose `userRequest` ends with your message, ref included (spaces at the ends removed; Orchestrator puts a `[via ...]` tag in front). After a steer, or for a Start, take the oldest turn after the boundary: a steer joins the running turn, and a new orchestrator's first turn is the request.

- Found: relay its `agentResponse`. Keep it faithful; shorten only for a phone, and send a long reply as a file. A turn with `unfinished` stopped before it finished: say so and what it said.
- `session_wait` shows `waiting_input` or `blocked`: the orchestrator asks something. Run ao-answer for it, show what it finds, and never send the message again.
- The orchestrator asks the user something back in its reply: show it as a card if it gives clear options, and send the pick as a new "Send".
- Not found after 5 minutes: tell the user the orchestrator is still on it, and offer "I'll message you when it replies." On yes, create a routine every 5 minutes that runs this step once. When it finds the turn, it reports it and deletes itself. A question it finds goes through ao-answer, once per request (kept in `/workspace/ao-bot/shown.txt` as ao-answer does). The routine ends when it finds your turn or the user says stop.
- An error that says the message was sent and only the wait failed: never send it again. Tell the user it was delivered, and read the reply later with `session_read`.
- Any other send error (a timeout, a lost connection, a server error): the message may have arrived. Never send it again. Look for it after the boundary with `session_read`, and tell the user whether it is there.

## 5. After
If the orchestrator started workers, list them in one line (ao-status "Sessions" for that project). Don't watch them unless the user asks. Their questions reach the user through ao-answer.
