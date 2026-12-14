# ao follow-up

Have Orchestrator wake you later, or the moment a worker reports. Only an
Orchestrator V2 orchestrator can set follow-ups, from its own session.

## Syntax

```text
ao follow-up in <duration> [--worker <session-id>] <instruction>
ao follow-up watch <worker-session-id> --state <state> [--timeout <duration>] <instruction or condition>
ao follow-up list [--all]
ao follow-up cancel <id>
```

`<duration>` looks like `45m` or `2h`, up to 30 days. `--state` is
`checkpoint`, `needs_input`, `stuck`, `done`, `silent` or `any`. The text is up to 1000
characters.

## When it fires

- `in`: about a minute after the time passes, Orchestrator wakes you with the
  instruction. With no live orchestrator in the project it waits until there is
  one. `--worker` only names who it is about; the worker is not told.
- `watch --state done|needs_input|stuck|silent`: the text is your instruction.
  The first report in that state from that worker wakes you at once, with the
  instruction beside it, even a done report that would otherwise wait.
  `silent` is the report Orchestrator writes when the worker's turn ended
  mid-task without a report.
- `watch --state checkpoint|any`: the text is a **condition**, such as "CI
  passes on your PR". Orchestrator sends the worker one message asking it to
  run `ao report --checkpoint --follow-up <id> --note ...` once the condition is
  true. Only that report fires the watch; the worker's other checkpoints still
  wait. If the worker can't be sent that message, the command fails and no
  watch is kept.
- `--timeout`: if the watch hasn't fired by then, you are woken anyway and the
  watch closes as `timed_out`. Checkpoint and any watches default to 2h; done,
  needs_input, stuck and silent watches have no timeout unless you set one.

A follow-up fires once. `list` shows open ones; `--all` adds fired, timed-out
and canceled ones. Cancel one you no longer need.

**Examples:**

```bash
ao follow-up in 45m --worker ao-12 "Check whether CI passed on the PR"
ao follow-up watch ao-12 --state done "Review the PR and merge if green"
ao follow-up watch ao-12 --state checkpoint --timeout 3h "CI passes on your PR"
ao follow-up list
ao follow-up cancel fu_3f9a2c1d7e4b
```
