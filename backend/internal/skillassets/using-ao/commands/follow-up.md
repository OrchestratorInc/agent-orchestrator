# ao follow-up

Have Orchestrator wake you later, or the moment a worker reports. Only an
Orchestrator V2 orchestrator can set follow-ups, from its own session.

## Syntax

```text
ao follow-up in <duration> [--worker <session-id> [--state <state>]] <instruction>
ao follow-up in <duration> --user [--unless <event> [--max-attempts <n>]] [--about <ref>] <instruction>
ao follow-up watch <worker-session-id> --state <state> [--timeout <duration>] <instruction or condition>
ao follow-up watch --user --state <event> [--about <ref>] <instruction>
ao follow-up list [--all]
ao follow-up cancel <id>
```

`<duration>` looks like `45m` or `2h`, up to 30 days. `--state` is
`checkpoint`, `blocked`, `needs_input`, `stuck`, `done`, `silent` or `any`;
`blocked`, `needs_input` and `stuck` each match a worker's blocked report. With `--user`,
`<event>` is `user_replied` (any message from the user), `question_answered`
(see `--about` below) or `user_returned` (the user is back at the app). The text is up to 1000
characters.

## When it fires

- `in`: when the time passes, Orchestrator wakes you with the instruction. If
  you are idle it waits about 20 seconds more, so events landing together
  reach you as one wake. With no live orchestrator in the project it waits
  until there is one. `--worker` names who it is about; the worker is not
  told. A timer on a worker closes early and wakes you at once when that worker
  reports done (or the `--state` you gave: `done`, `blocked` or `silent`), or
  sends a report naming the timer with `--follow-up`.
- `watch --state done|blocked|silent`: the text is your instruction.
  The first report in that state from that worker wakes you at once, with the
  instruction beside it, even a done report that would otherwise wait. A report
  that names the watch with `--follow-up` fires it too.
  `silent` is the report Orchestrator writes when the worker's turn ended
  mid-task without a report.
- `watch --state checkpoint|any`: the text is a **condition**, such as "CI
  passes on your PR". Orchestrator sends the worker one message asking it to
  run `ao report --done --follow-up <id> --note ...` once the condition is
  true. Only that report fires the watch and closes it; the worker's other
  reports do not. If the worker can't be sent that message, the command fails and no
  watch is kept.
- A worker started by another worker reports to that worker, not to you, so it
  can't be watched: watch the worker that started it, or set a timer.
- `--timeout`: if the watch hasn't fired by then, you are woken anyway and the
  watch closes as `timed_out`. Checkpoint and any watches default to 2h; done,
  needs_input, stuck and silent watches have no timeout unless you set one.

## Follow-ups with the user

- `in <duration> --user`: wakes you at that time about the user.
- `in <duration> --user --unless <event>`: a nudge. It fires only if the event
  has not happened by then, and closes itself as `satisfied` if it happens
  first, such as the user answering before the 2h nudge. `--max-attempts`
  (default 1, up to 10) is how many nudges you get; once they are used up and
  there is still no answer, the item goes to the user's digest instead of
  waking you again.
- `watch --user --state <event>`: wakes you when the event happens, such as
  `user_returned` to raise something once the user is back.
- `--about` names the notification, question or digest item it follows up on.
  Without `--about`, any message the user sends you counts as
  `question_answered`; messages in a worker's chat do not.
  With it, only resolving that request counts: the pending approval or
  question named by its `requestId` from `pending_list`, answered in its chat
  or by your own `pending_respond`. Your own answer closes it too, so a
  satisfied follow-up does not always mean the user answered. Nothing answers
  a `question_answered` follow-up about anything else, such as a notification
  (`ntf_…`): a nudge fires when due unless you cancel it, and a watch never
  fires, so don't set one.
  A chat message never answers a particular question, so several nudges about
  different questions stay open when the user writes about something else.
  If the user answers one in chat instead, cancel its follow-up yourself; one
  already closed by resolving the request needs no cancel.
- Write the text of a follow-up with the user for the user, such as "Approve
  the green theme preview?": if they never answer, it goes to their digest as
  "Still waiting on you: <text>".

A wake from a follow-up with the user still ends with one outcome
(`ao wake done`), and a tell still passes the quiet window and pause rules.

A follow-up fires once (a nudge up to `--max-attempts` times). `list` shows open ones; `--all` adds fired, timed-out
canceled and satisfied ones, and marks follow-ups with the user "with you".
Cancel one you no longer need.

## Which one to use

- A worker's result must be acted on before the others finish (review, merge, a task that depends on it): `watch <worker> --state done`.
- Something specific must happen inside a worker first (CI passes, a migration runs): `watch <worker> --state checkpoint "<condition>"`, with `--timeout` if 2h is wrong.
- You want to hear if one particular worker goes quiet, even though silent workers don't wake you by default: `watch <worker> --state silent`.
- You need to look again after some time, with nothing to watch for: `in <duration>`.
- You expect a worker to finish by a time and want to look then either way: `in <duration> --worker <id>`; its done wakes you early.
- A worker waits on an approval or question the user must answer in its chat: `in <duration> --user --unless question_answered --about <requestId>`, one nudge.
- You asked the user something in chat that blocks work: `in <duration> --user --unless user_replied "<the question>"`. Any reply closes it, so if the reply did not answer, set a new one.
- The user said they will do something later: `in <duration> --user --unless user_replied "<what they said>"`.
- Don't set a follow-up for something that already wakes you, like needs_input or stuck.

**Examples:**

```bash
ao follow-up in 45m --worker ao-12 "Check whether CI passed on the PR"
ao follow-up watch ao-12 --state done "Review the PR and merge if green"
ao follow-up watch ao-12 --state checkpoint --timeout 3h "CI passes on your PR"
ao follow-up in 2h --user --unless question_answered --about req_8c2 "Nudge about B's schema question"
ao follow-up watch --user --state user_returned "Give the user the release summary"
ao follow-up list
ao follow-up cancel fu_3f9a2c1d7e4b
```
