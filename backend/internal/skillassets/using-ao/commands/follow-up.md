# ao follow-up

Have Orchestrator wake you later, the moment a worker reports, or when a pull
request changes. Only an
Orchestrator V2 orchestrator can set follow-ups, from its own session.

## Syntax

```text
ao follow-up in <duration> --requested-by <who> [--worker <session-id> [--state <state>]] <instruction>
ao follow-up in <duration> --requested-by <who> --user [--unless <event> [--max-attempts <n>]] [--about <ref>] <instruction>
ao follow-up watch <worker-session-id> --requested-by <who> --state <state> [--timeout <duration>] <instruction or condition>
ao follow-up watch --requested-by <who> --user --state <event> [--about <ref>] <instruction>
ao follow-up watch --requested-by <who> --pr <owner/repo#N or link> --state <pr-event> <instruction>
ao follow-up list [--all]
ao follow-up cancel <id>
```

`<duration>` looks like `45m` or `2h`, up to 30 days. `--state` is
`checkpoint`, `blocked`, `needs_input`, `stuck`, `done`, `silent` or `any`;
`blocked`, `needs_input` and `stuck` each match a worker's blocked report. With `--user`,
`<event>` is `user_replied` (any message from the user), `question_answered`
or `user_returned` (the user is back at the app). The text is up to 1000
characters.

## Who asked for it

`--requested-by` is required when you set one:

- `user`: the user asked for this reminder or watch, in the chat or in their
  objective or rules. A rule you wrote yourself is not the user asking. It shows
  in their app, where they can remove it.
- `orchestrator`: it is your own idea, for your own work. The user never sees
  it. It wakes you the same way, and what you tell the user after it fires
  still reaches them.

Ask whether the user would look for it in their list. Being asked to do the
work is not being asked for the check on it, even in the same message:

| The user says | You set | `--requested-by` |
| --- | --- | --- |
| "Remind me later to debug this" | a timer to remind them | `user` |
| "Tell me when CI finishes on #42" | a PR watch | `user` |
| "Check on that worker in an hour and tell me" | a timer about the worker | `user` |
| "Claim these two PRs" | a 2-hour check on the worker | `orchestrator` |
| "Fix the login bug" | a watch for the worker's done report | `orchestrator` |
| "I'll decide tomorrow" | a nudge in case they don't answer | `orchestrator` |

One message can need both: "claim #42 and remind me at 5 to test it" is a
reminder with `user`, and any check you add on the worker is `orchestrator`.
If you can't tell, use `user`. `--user` is something else: it says a follow-up
is about the user, not who asked for it. If the user later asks for something
you already set for yourself, cancel yours and set it again with `user`.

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
- Write the text of a follow-up with the user for the user, such as "Approve
  the green theme preview?": if they never answer, it goes to their digest as
  "Still waiting on you: <text>".

## Watching a pull request

Set a watch when the user asks you to follow a PR. Don't look for PRs to watch
on your own: the ones your workers open are followed already, as described
below. If the command says you don't have PR watch, attach it with
`ao orchestrator set-objective-rules <id> --pr-watch on`.

`watch --pr` wakes you when something happens on any GitHub pull request the
user's GitHub account can see. `<pr-event>` is:

- `addressed`: every review comment the user started is replied to, resolved or
  outdated, or their review is requested again. Set it after a review was
  posted. Only comments still open when you set it, or opened later, count:
  for a review without line comments only the new request counts, so use
  `new_commits` there if you want to look at the next push.
- `review_requested`: the user's own review is requested (not a team's) after
  you set the watch. A request already open then does not count; check for one
  yourself first.
- `new_commits`: commits were pushed after you set the watch.
- `ci_finished`: the checks of the latest commit finished, with the result.
  Fires at once if they already have, unless your last `ci_finished` watch on
  this PR already reported that result for that commit. A rerun that fails again
  counts as new. On a commit with no checks at all it fires once none has
  started for about 10 minutes.
- `closed`: it was merged or closed.
- `needs_user`: a person has to act: it is ready for review (checks passed, a
  person's approval is missing), ready to merge (checks passed, approved if
  needed, no conflicts), ready except for an update from its base branch, or
  stuck. Each moment is told once, and again only after the PR stopped being
  ready. Use this unless you need another event.

### PRs your workers are fixing

Orchestrator already follows these. It sends their CI failures, review comments
and conflicts to the worker, and keeps one `needs_user` watch on each for you
(`list` shows it), so you hear of the PR only when it is ready for review, ready
to merge, or stuck: the worker sat on a problem for 30 minutes, or left it.

- Your own watch on such a PR, for any event but `closed`, joins that watch and
  adds your instruction to it. The command says so. Setting it twice adds
  nothing. If both instructions together are over 1000 characters, it is refused
  and nothing changes: shorten yours, or cancel that watch first.
- One the user asked for (`--requested-by user`) keeps its exact event, such as
  "tell me when CI finishes". The user's `needs_user` watch and your own
  instructions are kept apart, and one wake carries both.
- If the worker ends or releases the PR, the watch stays
  until the PR is merged or closed. Orchestrator looks at the PR on GitHub from
  then on.
- These need no PR watch. Canceling the automatic one does not last while a
  worker is on the PR: it is set again.

Any number of PRs can be watched. Orchestrator looks at each about every 5
minutes, and less often the more there are: about every 10 minutes for 200 PRs
and every 25 for 500. It also waits 15 minutes and more when GitHub's hourly
allowance runs low, because workers' PRs come first. The wake says what happened
and carries your instruction.

A watch keeps going after it fired: it wakes you each time its event happens
again, until the PR is merged or closed. Don't set it again. If the user wanted
to hear of something once, such as "tell me when CI finishes", cancel the watch
after you told them. When the PR is merged or closed, every watch on it other
than `closed` ends as `satisfied` without waking you. If GitHub does not show
the PR to the user's account, the watch fires, says so and ends. There is no
`--timeout`; add a timer if you also want to look at a set time.

A wake from a follow-up with the user ends like any other: what you write after
your last command reaches the user, and it still passes the quiet window and
pause rules.

A follow-up fires once, except a PR watch, and a nudge up to `--max-attempts`
times. `list` shows open ones; `--all` adds fired, timed-out
canceled and satisfied ones, and marks follow-ups with the user "with you".
Each line ends with who asked for it, so you can answer when the user asks what
is running.
Cancel one you no longer need.

## Which one to use

- A worker's result must be acted on before the others finish (review, merge, a task that depends on it): `watch <worker> --state done`.
- Something specific must happen inside a worker first (CI passes, a migration runs): `watch <worker> --state checkpoint "<condition>"`, with `--timeout` if 2h is wrong.
- You want to hear if one particular worker goes quiet, even though silent workers don't wake you by default: `watch <worker> --state silent`.
- You need to look again after some time, with nothing to watch for: `in <duration>`.
- You expect a worker to finish by a time and want to look then either way: `in <duration> --worker <id>`; its done wakes you early.
- A PR you don't have a worker on must be looked at again once its author acts: `watch --pr <owner/repo#N> --state needs_user|addressed|new_commits|ci_finished|closed`. Use this instead of a timer or routine that checks one PR.
- You asked the user something that blocks work: `in <duration> --user --unless question_answered --about <ref>`, one nudge.
- The user said they will do something later: `in <duration> --user --unless user_replied "<what they said>"`.
- Don't set a follow-up for something that already wakes you, like needs_input or stuck.

**Examples:**

```bash
ao follow-up in 3h --requested-by user "Remind the user to call the bank"
ao follow-up in 45m --requested-by orchestrator --worker ao-12 "Check whether CI passed on the PR"
ao follow-up watch ao-12 --requested-by orchestrator --state done "Review the PR and merge if green"
ao follow-up watch ao-12 --requested-by orchestrator --state checkpoint --timeout 3h "CI passes on your PR"
ao follow-up in 2h --requested-by orchestrator --user --unless question_answered --about ntf_8c2 "Nudge about B's schema question"
ao follow-up watch --requested-by user --user --state user_returned "Give the user the release summary"
ao follow-up watch --requested-by orchestrator --pr acme/web#42 --state addressed "Review it again: check that each comment was fixed"
ao follow-up list
ao follow-up cancel fu_3f9a2c1d7e4b
```
