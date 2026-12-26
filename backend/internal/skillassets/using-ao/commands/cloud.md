# ao cloud

Check whether this computer is strained, and ask the desktop app to suggest
moving the work to Orchestrator Cloud. The app decides whether the suggestion
shows: it applies the user's choice in Settings ("When this computer is busy"),
their snoozes and a cap per session, and the user chooses. Never move sessions
yourself.

```bash
ao cloud advise --json --workers 6   # before starting 6 workers
ao cloud advise --json --workers 0   # before one long task
ao cloud suggest --reason "6 parallel workers on a Mac short of memory" --workers 6
```

`advise` prints:

- `recommend`: true when moving would help (memory high, little disk
  space left, on battery, many sessions or a low battery) and a suggestion would show. Only then, and
  only when `offload.reason` is `not_enabled`, run `ao cloud suggest`.
- `reasons`: `memory_high`, `disk_low`, `on_battery`, `many_sessions`,
  `battery_low`.
- `wouldShow` and `blockedBy`: whether a suggestion would show now, and if not
  why (`app_not_running`, `user_switch_off`, `snoozed`, `session_cap`,
  `no_github_remote`, ...).
- `signals`: memory, free disk space, power and running sessions, coarse.
- `lastRequest.outcome`: what the user did with your last suggestion
  (`shown`, `accepted`, `dismissed`, `snoozed`, `blocked`, `expired`).

`suggest` takes a short reason (at most 140 characters; links and markup are
removed before the user sees it) and the number of workers the plan starts.
The card appears in your chat once your turn ends, so start the workers, call
`suggest`, then finish your turn. Ask once: after a dismissal, carry on locally.
A worker the user moves continues in Orchestrator Cloud and leaves your local
sessions.

## Offload, when the user turned it on

When the user chooses "Move work to the cloud", an orchestrator may start
workers in Orchestrator Cloud itself. `advise` adds an `offload` block either way:

- `canOffload`: you may start a cloud worker now. When it is false, `reason`
  says why: `not_enabled`, `signed_out`, `no_plan`, `plan_full` (the plan has no
  room now), `user_limit` (the user's own limit is reached) or
  `cloud_unavailable` (Orchestrator Cloud could not be checked).
- `workersLeft`: how many more cloud workers you may start now, within the
  user's plan (`planWorkersLeft`, absent when it sets no limit) and their own
  limit (`maxCloudWorkers`, null when they set none). Null means no limit.
- `runningCloudWorkers`: the account's cloud workers that have not ended,
  including ones the plan does not bill, such as on the account's own Coder
  (the user's own, in a one-person account).

Offload a task only when advise says this computer is strained
(`signals.strained`) or the task is long or test-heavy, and run advise again
before each further offload. Tell the user in one line what runs in the cloud
and why. Find the cloud project for the same repository
with `ao project ls --host cloud` and `ao project get <id> --host cloud`. A
cloud worker starts from the repository's remote, not from this computer: if
the task needs commits that are not pushed, have a local worker push them to a
branch first and name that branch in the task. When no cloud project matches or
the start is refused (exit 5), run the task here and say why. Any other failed
start, such as one that timed out, can leave a worker behind: look for it with
`ao session ls --host cloud`. Follow the worker if it is there, or end it before
you run the task here. Never run one task in both places.

Start one with `ao task start "<task>" --worker --host cloud --project <cloud-project-id> --wait`,
follow it with `ao session get <id> --host cloud`, and end it with
`ao session kill <id> --host cloud` once its work is done. While cloud offload
is on, that start checks the plan and the limit again, one start at a time on
this computer: with no room it starts nothing and is refused (exit 5), and the
task should run on this computer instead, or you ask first as below.

When `canOffload` is false, or advise fails or prints no `offload` block, run
the work on this computer. For any `reason` but `not_enabled`, offload is on but
not possible now: when you would have offloaded the task, tell the user in one
line why it stays here.

Ask the user first, once for all such tasks, in two cases: they asked for the
cloud, or the `reason` is `plan_full` or `user_limit` and this computer is
strained. Offer to wait for a free place, to run here anyway, or to upgrade the
plan (for `user_limit`, to raise the limit).

Never start cloud work on your own in any other case, and leave moving a session
to the user.

## When a worker stopped because the computer ran out

If AO tells you that workers stopped because this computer ran out of disk
space or memory, do not start them again as they were: until the user has made
room they stop the same way. Their files stay in the worktree. AO shows the
user the reason and, where it can, offers to move the stopped worker to the
cloud; that move is theirs to choose. New work may go to the cloud when
`offload.canOffload` is true.

`ao cloud offload status` shows the setting. By default the plan alone limits the
cloud workers. Only the user turns offload on, sets a higher limit of their own
(`ao cloud offload on --max N`) or removes it (`--max none`); from inside a
session these are refused (exit 5). `ao cloud offload off` works from anywhere.
