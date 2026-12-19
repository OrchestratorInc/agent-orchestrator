# ao cloud

Check whether this computer is strained, and ask the desktop app to suggest
moving the work to Orchestrator Cloud. The app decides whether the suggestion
shows: it applies the user's switch ("Suggest Orchestrator Cloud when this
computer is busy"), their snoozes and a cap per session, and the user chooses. Never move
sessions yourself.

```bash
ao cloud advise --json --workers 6   # before starting 6 workers
ao cloud advise --json --workers 0   # before one long task
ao cloud suggest --reason "6 parallel workers on a Mac short of memory" --workers 6
```

`advise` prints:

- `recommend`: true when moving would help (memory high, on battery, many
  sessions or a low battery) and a suggestion would show. Only then run
  `ao cloud suggest`.
- `reasons`: `memory_high`, `on_battery`, `many_sessions`, `battery_low`.
- `wouldShow` and `blockedBy`: whether a suggestion would show now, and if not
  why (`app_not_running`, `user_switch_off`, `snoozed`, `session_cap`,
  `no_github_remote`, `local_dependency`, ...). `local_dependency` means the
  work needs files, keys or services only this computer has.
- `signals`: memory, power and running sessions, coarse.
- `lastRequest.outcome`: what the user did with your last suggestion
  (`shown`, `accepted`, `dismissed`, `snoozed`, `blocked`, `expired`).

Do not suggest or offload work that needs this computer: work that runs or
writes files outside the repository, uses keys or credentials stored only on
this computer, talks to local services or devices, or must leave files on this
computer. Those files, keys and services stay here when a session moves, so
the work would break in the cloud. Keep it local and do not run `suggest` for
it. The app checks each worker too and never offers one that needs this
computer.

`suggest` takes a short reason (at most 140 characters; links and markup are
removed before the user sees it) and the number of workers the plan starts.
The card appears in your chat once your turn ends, so start the workers, call
`suggest`, then finish your turn. Ask once: after a dismissal, carry on locally.
A worker the user moves continues in Orchestrator Cloud and leaves your local
sessions.
