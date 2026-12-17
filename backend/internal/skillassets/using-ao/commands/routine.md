# ao routine

Wake a project's Orchestrator V2 orchestrator on a schedule, such as a morning
brief. Add, change or remove routines only when the user asks.

## Syntax

```text
ao routine add <project> --name <name> --schedule "<cron>" [--run-as worker|orchestrator] [--catch-up 2h|next] [--only-if-changed=false] <instruction>
ao routine list [project] [--json]
ao routine remove <id> [--project <project>]
ao routine pause <id> [--project <project>]
ao routine resume <id> [--project <project>]
```

`pause` stops a routine from running until `resume`; a resumed routine skips
the runs it missed and runs at its next scheduled time. The user can also
pause one from the orchestrator's panel.

`ao orchestrator routine add|list|remove|pause|resume` is the same command under its
Orchestrator V2 name, and `--orchestrator` is an alias of `--project`.

`--schedule` is a 5-field cron expression (minute hour day-of-month month
day-of-week) in this machine's local time zone, such as `"0 9 * * 1-5"`. A
routine runs at most once every 15 minutes. The instruction is up to 1000
characters.

## Who runs it

- `--run-as worker` (the default): Orchestrator starts a hidden worker in a
  fresh checkout of the project's repositories, with the instruction as its
  task. The user never sees it. Its `ao report --done` note wakes the
  orchestrator with the result: the whole note (up to 4000 characters), the
  text of any file it reported with `--artifact` (up to 32 KB), and the links
  of PRs it opened. A reported file also becomes the orchestrator's own
  artifact. The worker makes a file or a PR only when the instruction asks for
  one, so ask for them only when the user did. The orchestrator decides what to
  do with the result: act on what its objective and rules cover, otherwise
  recommend and ask. A tell about it shows the full result under the tell.
  Read the rest of its conversation with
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
- Runs missed while Orchestrator was off collapse into one catch-up run, not
  one per missed time, and only inside `--catch-up`: a duration such as `2h`,
  or `next` (the default) for any time before the next scheduled run. Past
  the window the run is skipped and recorded as missed. Use about `1h` to `2h`
  for a reminder tied to a time of day, and `next` for briefs and summaries.
- A late run says it is late ("due at 6:30 pm, runs late because Orchestrator
  wasn't running"); pass that on to the user.
- Like other background wakes, a routine waits 20 seconds after its time while
  the orchestrator is idle, so wakes that land together go out as one.
- Routines show in the orchestrator's panel with their schedule, next run and
  last result.
- While the project is paused (`ao orchestrator pause <id>`, or
  `ao project set-config <project> --paused true`)
  a due routine waits, and comes once in the message sent on unpause.
- Changes take effect without restarting the orchestrator.

## Example

```bash
ao routine add my-project --name "Morning brief" --schedule "0 9 * * *" \
  "Summarize what each worker did overnight and what needs me"
ao routine list my-project
ao routine remove rt_3f9a2c1d7e
```
