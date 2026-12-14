# ao routine

Wake a project's Orchestrator V2 orchestrator on a schedule, such as a morning
brief. Add, change or remove routines only when the user asks.

## Syntax

```text
ao routine add <project> --name <name> --schedule "<cron>" [--run-as worker|orchestrator] [--only-if-changed=false] <instruction>
ao routine list [project] [--json]
ao routine remove <id> [--project <project>]
```

`--schedule` is a 5-field cron expression (minute hour day-of-month month
day-of-week) in this machine's local time zone, such as `"0 9 * * 1-5"`. A
routine runs at most once every 15 minutes. The instruction is up to 1000
characters.

## Who runs it

- `--run-as worker` (the default): Orchestrator starts a hidden worker in a
  fresh checkout of the project's repositories, with the instruction as its
  task. The user never sees it. Its `ao report --done` note wakes the
  orchestrator with the result; read the rest of its conversation with
  `session_read` before it is removed, about an hour after the result is
  delivered. If it asks for an approval or an answer, the orchestrator is woken
  to give one with `pending_list` and `pending_respond`. A worker that has not
  reported after 6 hours is stopped and the orchestrator is told.
- `--run-as orchestrator`: the orchestrator gets
  `Routine '<name>' is due: <instruction>`, followed by any waiting reports,
  and does it in its own turn. Routines due at the same time share one message.

## When it runs

- With `--only-if-changed` (the default) a run is skipped when nothing changed
  since the last run: no new report, no worker's latest report changed, and
  the open follow-ups are the same.
- A run missed while Orchestrator was off happens once when it starts again,
  not once per missed time.
- While the project is paused (`ao project set-config <project> --paused true`)
  a due routine waits, and comes once in the message sent on unpause.
- Changes take effect without restarting the orchestrator.

## Example

```bash
ao routine add my-project --name "Morning brief" --schedule "0 9 * * *" \
  "Summarize what each worker did overnight and what needs me"
ao routine list my-project
ao routine remove rt_3f9a2c1d7e
```
