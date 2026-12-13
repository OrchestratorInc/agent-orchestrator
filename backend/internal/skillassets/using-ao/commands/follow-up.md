# ao follow-up

Have Orchestrator wake you later, or the moment a worker reports. Only an
Orchestrator V2 orchestrator can set follow-ups, from its own session.

## Syntax

```text
ao follow-up in <duration> [--worker <session-id>] <instruction>
ao follow-up watch <worker-session-id> --state <state> <instruction>
ao follow-up list [--all]
ao follow-up cancel <id>
```

`<duration>` looks like `45m` or `2h`, up to 30 days. `--state` is
`checkpoint`, `needs_input`, `stuck`, `done` or `any`. The instruction is up to
1000 characters: write what you mean to do when it fires.

## When it fires

- `in`: about a minute after the time passes, Orchestrator wakes you with the
  instruction. With no live orchestrator in the project it waits until there is
  one.
- `watch`: the first matching report from that worker wakes you at once, even a
  checkpoint or done report that would otherwise wait, with the instruction
  beside the report.

A follow-up fires once. `list` shows open ones; `--all` adds fired and canceled
ones. Cancel one you no longer need.

**Examples:**

```bash
ao follow-up in 45m --worker ao-12 "Check whether CI passed on the PR"
ao follow-up watch ao-12 --state done "Review the PR and merge if green"
ao follow-up list
ao follow-up cancel fu_3f9a2c1d7e4b
```
