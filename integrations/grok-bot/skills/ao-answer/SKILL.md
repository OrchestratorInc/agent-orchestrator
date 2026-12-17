---
name: ao-answer
description: >-
  Find sessions that wait on the user, show each question or approval as
  options to tap, and send the user's pick back. Also away mode. Use for
  "what's waiting on me", "answer <session>", "approve it", "I'm away till
  6", "I'm back", the AO waiting check routine, and any message from the user
  while memory says away mode is on.
---
Follow the ao-rules skill. Answers go straight to the session that asked, not through the orchestrator.

## Find what's waiting
On every host, `session_list` with `active` true. Then `pending_list` for each session that is `waiting_input` or `blocked`, and on Cloud also for each `active` one, because a Cloud approval doesn't show in the list. Three kinds:

| Kind | What it is |
|---|---|
| `approval` | Permission to run a command or change files: `summary`, `detail.input`, and the options in `detail.decisions` |
| `user_input` | A question on a computer: `detail.message`, and one field per question in `detail.schema.properties` |
| reply | `pending` is empty, but the end of the newest turn (`session_read` with `limit` 1) asks the user something. Check sessions that are `waiting_input` or `blocked`. Only when the user asks what waits on them or is back from away, also check `idle` ones whose newest turn is under a week old |

## Show it
In a message, say for each session what it works on and what it needs, in one or two sentences. Then one card (ao-rules "Write") that names the session in each question:
- **approval**: the command or change word for word in the message, "High risk" if ao-rules says so, and the labels of `decisions` as options. No `detail.input`, or a text that ends in `…`: say that you can't see all of it, and link the session's `url`.
- **user_input**: every question in order. Options are the `oneOf` titles or `enum` values, word for word. A field with `type` `array` takes several picks: its options are in `items.anyOf` or `items.enum`. Put long explanations of options in the message. A field whose `_meta._askUserQuestionCustomAnswer.questionId` names another field is that question's "Other" box: offer it as a typed answer there. Any other text field takes a typed answer. If `detail.inputMode` is `url`, link the session's `url` instead.
- **reply**: the question, with its options if it gives clear ones. A waiting session that asks nothing: link its `url`.

Each time you show a request, in chat or in a routine, add it to `/workspace/ao-bot/shown.txt`: `<host>/<session> <requestId>`, or `<host>/<session> reply <at>`.

## Answer
A typed answer that asks you something or puts it off is no pick: reply to it, and leave the request waiting. With the user's pick, on that session's host:
- **approval**: `pending_respond` with `requestId`, `decisionId` (the `id` of the picked decision) and `confirmed` true. An approval takes only its own decisions. If the user typed something else than a clear yes or no, send the reject decision, then their text with `session_send`.
- **user_input**: `pending_respond` with `requestId`, `action` `accept`, `confirmed` true and `content`: each field name with the picked option's `const` or `enum` value, not its title, and a list of them for an `array` field. For a typed "Other" answer, fill the "Other" field and leave its question out. No "Other" field: `decline`, then send their text with `session_send`. If the user declines: `action` `decline` and no `content`.
- **reply**: `session_send` with the answer. If the user typed it, say that it is their own answer and not one of the options, so that the agent doesn't ask again.

Confirm in one line. "Not pending" means somebody already answered it: say so. Then check that session again: a session often asks its next question at once.

## Waiting check
For the **AO waiting check** routine, and for a routine that watches a session. Show only what isn't in `shown.txt`. Send nothing when nothing is new.

## Away mode
On: save the start and end time, and say you will send one summary. With an end time, set the one-time routine **Away mode ends** to that time, with the prompt `Away mode ends. Follow ao-answer "Away mode", Off.` Until then show no cards. If the user writes about something else, do it, add "3 things wait, say I'm back to see them", and stay in away mode.

Off, when the user says they are back or at the end time. If away mode is off already, send nothing.
1. Save away mode off, and pause **Away mode ends**.
2. Read the news in `/workspace/ao-bot/held`, then empty it. `needs_input`: skip it. `agent_finished`: ao-event "A finished turn". Anything else: one line each.
3. Find what's waiting, also in `idle` sessions.
4. Send one message with the news and what waits, then the card, also for requests that are in `shown.txt`.

Don't wait for the summary when something is high risk or stops a whole project: tell the user at once.
