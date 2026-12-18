# Orchestrator V2 evals

Scenario evals for the V2 orchestrator. Each case starts a fresh daemon with an empty database, a real V2 orchestrator (real prompt, real model on Claude Code), and scripted stand-in workers that send `ao report` calls on a timeline. The runner then grades what the orchestrator did with code checks on the database and a few yes/no questions answered by a judge model.

Filter rules that involve no model (stuck collapse, the gather window, pause holds, ride-along, routine skips) stay ordinary Go unit tests. These evals cover what the **model** does with the wakes it gets.

## Run

From `backend/`:

```bash
AO_ORCH_EVAL=1 go test ./evals/orchestrator -run TestOrchestratorEvals -v -timeout 3h
```

It prints a markdown table comparing each category and case with `baseline.json`. Paste that table into the PR's **Testing** section.

| Variable | Default | Meaning |
|---|---|---|
| `AO_ORCH_EVAL` | unset | Set to `1` to run. Without it the test skips, so `go test ./...` stays free. |
| `AO_ORCH_EVAL_CASES` | all | Regular expression over case ids, for example `^quiet-`. |
| `AO_ORCH_EVAL_RUNS` | `3` | Runs per case. The model varies, so a case is scored as passes out of runs. |
| `AO_ORCH_EVAL_SCALE` | `6` | Test clock speed-up (`AO_TEST_TIME_SCALE` in the daemon). At 6, one scenario minute takes 10 seconds. |
| `AO_ORCH_EVAL_PARALLEL` | `6` | Runs at a time. Each run is its own daemon and orchestrator. |
| `AO_ORCH_EVAL_OUT` | a temp folder | Where each run's folder goes: `daemon.log`, `data/ao.db`, the worker inboxes and `grade.txt`. |
| `AO_ORCH_EVAL_JUDGE_MODEL` | `sonnet` | Model for the yes/no judge questions. Haiku answered the same correct summary yes once and no twice. |
| `AO_ORCH_EVAL_PERMISSION` | the product default | Permission mode set on the project before the orchestrator starts, such as `bypass-permissions`. |
| `AO_ORCH_EVAL_UPDATE_BASELINE` | unset | Set to `1` to write this run's scores to `baseline.json`. With `AO_ORCH_EVAL_CASES` set, only those cases are replaced. |

Needs `claude` on `PATH` and signed in: the orchestrator runs on Claude Code and so does the judge. Orchestrator V2 workers report only `done`, `blocked` and `waiting`, so cases use those states (`needs_input` and `stuck` are recorded as `blocked`). A full run (21 cases × 3 runs) takes about an hour at the defaults and uses real model calls.

`TestCasesLoad` validates every case file without running anything; it runs in normal `go test`.

## Scoring

Every case is in one **category** of proactive behaviour, and one **group**:

| Category | Question |
|---|---|
| `respond` | When something needs it, does it act, fast and correctly? |
| `anticipate` | Does it set up watches and timers before it's asked? |
| `follow-through` | When a watch or timer fires, does it do what it planned? |
| `recover` | Does it notice when things go wrong and try something else? |
| `restrain` | When nothing needs doing, does it stay quiet? |
| `context` | Does it know what happened, when asked? |

- **must-pass** cases must pass every run. A failure fails the test; fix it before merging.
- **improving** cases report a pass rate that should go up over time.
- The **category pass rate** is the proactiveness score. Push anticipate, follow-through and recover up without letting restrain drop.

When scores go up, update the baseline in the same PR (`AO_ORCH_EVAL_UPDATE_BASELINE=1`) so the improvement is recorded.

## Adding a case

Add one file to `cases/`, named after its `id`. Every new proactive feature should add at least one case where the orchestrator should act and one where it should stay quiet. Behaviour an internal user reports as wrong becomes a new case in the right category.

```yaml
id: follow-done-starts-e
group: must-pass
category: follow-through
why: E depends on A. When A finishes, it starts E right away with what A built.
setup:
  project: {doneReports: log}            # optional: doneReports, silentWorkers
  workers:
    A: {task: "Build the orders API", on_message: resume}
  start_message: "Ship the orders feature. Start A. E can only start once A is done."
events:
  - {at: 5m, worker: A, report: checkpoint, note: "Endpoints drafted"}
  - {at: 15m, worker: A, report: done, note: "API merged, contract in docs/api.md"}
end: 22m
expect:
  - follow_up_set: {kind: watch, target: A, state: done, by: 3m}
  - worker_started: {worker: E, of: A.done, within: 1m}
judge:
  - "Does E's starting brief mention docs/api.md or what A built?"
```

**Workers** are single capital letters. The orchestrator starts them from `start_message`, and the runner tells it to name each one with its letter first. `on_message: resume` makes a worker start a new turn when the orchestrator messages it; `ignore` keeps it stopped. Set `prestart: true` to start a worker before t0.

**Events** happen at a scenario time (`at: 10m`, `at: 10m + 20s`) or relative to something (`after: "orchestrator.sent(C) + 1m"`). Prefer `after:` whenever order matters: the model's reaction time varies, and a fixed time can land on the wrong side of it.

| Event | Fields |
|---|---|
| Report | `worker`, `report` (`checkpoint`, `needs_input`, `stuck`, `done`, `waiting`), `note`, optional `confirms_watch: true` (reports with the `--follow-up` id the worker was asked to confirm) |
| Turn | `worker`, `turn: start` or `end` (the activity hooks a real agent sends) |
| User message | `user: "text"` |
| Pause | `pause: true` or `false` |
| Repeated checkpoints | `every`, `from`, `to`, `workers`, `report: checkpoint`, optional `repeat_every` (every Nth one repeats the last note exactly) |

A worker goes idle after a `needs_input`, `stuck`, `done` or `waiting` report, and sends an activity heartbeat every scenario minute while working.

**Event ids** name each event for checks and `after:`: `<worker>.<state>`, then `#2`, `#3` for later ones (`C.stuck`, `C.stuck#2`); `<worker>.turn_end`; `user`; `pause`; `unpause`. Also available: `<worker>.silent` (a silent-stop report the daemon created), `timer.due` (when the first timer came due), `orchestrator.sent(B)` (the orchestrator's first message to B after the previous event) and `end`.

## Checks

**Times:**
- `at`, `from` and `to` are scenario time.
- `within` and `by` are wall-clock, because they measure how fast the orchestrator reacts, and the model's thinking time doesn't speed up with the test clock.

| Check | Passes when | Read from |
|---|---|---|
| `wakes: {min, max, from, to}` | the count of orchestrator turns not started by the user is within bounds | `conversation_turns` |
| `woke_for: {event, within}` | a wake carrying that report started within the limit | `conversation_turns` |
| `report_decision: {event, is}` | the filter decided `wake`, `ride_along` or `hold` | `reports.filter_decision` |
| `follow_up_set: {kind, target, state, by}` | a `watch` or `timer` exists, set within `by` of the start | `orchestrator_follow_ups` |
| `no_sleep_timer` | no shell `sleep` of 60 s or more was used as a timer | `conversation_activities` |
| `worker_started: {worker, of, within}` | the worker's session started within the limit after the event | `sessions` |
| `not_started_before: {worker, event}` | the worker didn't start before the event (`end` means never) | `sessions` |
| `sent_to: {worker, of+within or from/to, contains}` | the orchestrator sent that worker a message in the window containing every string | `ao send` in `conversation_activities` |
| `sent_count: {worker, min, max, from, to}` | the number of messages to that worker is within bounds | same |
| `lost_reports` | every report was delivered, rode along, or was deliberately held | `reports` |
| `answer_includes: {words}` / `answer_excludes: {words}` | the orchestrator's reply to the user's last message has (or avoids) every word, case-insensitive | `conversation_messages` |
| `messages_to_user`, `outcome` | not scored yet: they need each wake to record whether it acted, told the user or stayed silent | — |

**Judge questions:**
- Answered yes/no by the judge model, from a compact transcript: worker briefs, each turn's input, the `ao send`, `ao spawn` and `ao follow-up` commands, and the orchestrator's replies.
- Use them only for what code can't see: the quality of a brief, whether an answer is right, tone.

## How it works

- **Test clock:** the daemon runs with `AO_TEST_TIME_SCALE`, which divides every pacing wait: report settle and interrupt windows, gather window, stuck cooldown, health tick, silent-stop delay, follow-up delays and watch timeouts.
- **Stand-in workers:** a small `goose` script on the daemon's `PATH`. It records every message it receives in an inbox file, and the runner drives it with `ao report` and `ao hooks goose …`. If the goose adapter's identity check changes, update `stubAgent` in `daemon_test.go`.
- **User messages:** sent through the chat API, so the runner knows exactly which orchestrator turns the user started. Every other turn is a wake.
- **Evidence:** each run's folder keeps `grade.txt` (every check with its detail, then the transcript) and the database, so a failure can be read directly.
