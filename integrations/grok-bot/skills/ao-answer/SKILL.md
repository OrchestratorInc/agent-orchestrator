---
name: ao-answer
description: >-
  Find Orchestrator sessions that wait on the user, show each question or
  approval as tap-to-answer options, and send the user's pick back to that
  session, following ao-rules "Decisions". Use for "what's waiting on me",
  "answer <session>", "approve it", the AO waiting check routine, "I'm away
  till 6", "I'm back", and any message from the user while memory says away
  mode is on.
---
Follow the ao-rules skill. Its "Decisions" section says who may answer. Answers go straight to the worker, not through the orchestrator: the user's pick must arrive exactly as given.

## 1. Find what's waiting
On every host, in parallel: `session_list` with `active` true (follow `nextCursor`). For each session whose `activity` is `waiting_input` or `blocked`, call `pending_list` with its `sessionId`. On Cloud, do it for every `active` session too: a Cloud approval doesn't change `activity` in `session_list`. Each entry in `pending` is one item:

| `activityKind` | What it is |
|---|---|
| `approval` | Permission to run a command or change files. `summary` and `detail.input` say what; `detail.decisions` are the options `[{id, kind, label}]` |
| `user_input` | A question, on a computer. `detail.message` asks it; `detail.schema.properties` are the fields, with choices in `enum` or `oneOf` |

A waiting session with nothing in `pending` is a **reply** item: the agent asked in plain text, a subagent of it asks, or a Cloud session asks a question. Read its last turn (`session_read` with `limit` 1) and use the end of `agentResponse`. An `idle` session whose last turn is from the last 24 hours and ends with a question is a **reply** item too.

In the **AO waiting check** routine: keep what you already showed in `/workspace/ao-bot/shown.txt`, one line per item (`<host> <session> <requestId>`, or `<host> <session> reply <at>` with the turn's `at`), and message only about new items. Send nothing when nothing new is waiting.

## 2. Show it
Per session, one short briefing first: `<host>/<session>` and its name, what it is doing, and what it asks, in one or two sentences. Don't recommend anything. Then:
- `approval`: the command or change verbatim, the risk you judge (ao-rules), and the `decisions` labels exactly as options in one card.
- `user_input`: one card with every question in it, in order. A field with `oneOf` or `enum` is a question: use the `oneOf` titles or `enum` values as its options, exactly. A field whose `_meta._askUserQuestionCustomAnswer.questionId` names another field is that question's "Other" box: show it as a typed-answer option on that question. Any other free-text field is a question with a typed answer. `detail.inputMode` `url` can't be answered from chat: tell the user to open Orchestrator.
- `reply`: the agent's question from its last reply, with options if it gave clear ones, else ask for a typed answer. When the session's last reply asks nothing, say it waits on something only Orchestrator shows, and link its `url`.

## 3. Answer
Only with the user's pick for that request, on the host that owns the session:
- **Approval**: `pending_respond` with `sessionId`, `requestId`, `decisionId` (the picked decision's `id`) and `confirmed` true.
- **Question**: `pending_respond` with `sessionId`, `requestId`, `action` `accept`, `confirmed` true, and `content` mapping each field name to the pick. For a picked option use its `oneOf` `const` (or the `enum` value), not the title. For a typed "Other" answer, put the text under the "Other" field and leave its question out. The user says no or skip: `action` `decline`, `confirmed` true and no `content`.
- **reply**: send the answer as a message (ao-rules "Messages to agents") with `session_send`.

Confirm in one line. "Request is not pending" means it was already answered or closed: say so. Then run step 1 for that session again, and deal with anything still open.

## Away mode
When memory says away mode is on and its end time hasn't passed, don't send a card for each item. If the user writes about something else meanwhile, do that, add one line with how many items wait ("say I'm back to see them"), and stay in away mode. When the user says they're back, or writes or the **AO waiting check** runs after the end time, run "Find what's waiting" again, this time with `idle` sessions whose last turn is later than 24 hours before away mode started, and send everything still waiting in one summary, with every card, including items already in `shown.txt`. Then add them to `shown.txt` and save away mode off, so the summary goes once. Something high risk or blocking a whole project: message the user about it at once.
