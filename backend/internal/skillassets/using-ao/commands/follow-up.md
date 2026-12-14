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

- `in`: when the time passes, Orchestrator wakes you with the instruction. If
  you are idle it waits about 20 seconds more, so events landing together
  reach you as one wake. With no live orchestrator in the project it waits
  until there is one. `--worker` only names who it is about; the worker is not
  told.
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
- A worker started by another worker reports to that worker, not to you, so it
  can't be watched: watch the worker that started it, or set a timer.
- `--timeout`: if the watch hasn't fired by then, you are woken anyway and the
  watch closes as `timed_out`. Checkpoint and any watches default to 2h; done,
  needs_input, stuck and silent watches have no timeout unless you set one.

A follow-up fires once. `list` shows open ones; `--all` adds fired, timed-out
and canceled ones. Cancel one you no longer need.

## Which one to use

- A worker's result must be acted on before the others finish (review, merge, a task that depends on it): `watch <worker> --state done`.
- Something specific must happen inside a worker first (CI passes, a migration runs): `watch <worker> --state checkpoint "<condition>"`, with `--timeout` if 2h is wrong.
- You want to hear if one particular worker goes quiet, even though silent workers don't wake you by default: `watch <worker> --state silent`.
- You need to look again after some time, with nothing to watch for: `in <duration>`.
- Don't set a follow-up for something that already wakes you, like needs_input or stuck.

**Examples:**

```bash
ao follow-up in 45m --worker ao-12 "Check whether CI passed on the PR"
ao follow-up watch ao-12 --state done "Review the PR and merge if green"
ao follow-up watch ao-12 --state checkpoint --timeout 3h "CI passes on your PR"
ao follow-up list
ao follow-up cancel fu_3f9a2c1d7e4b
```
