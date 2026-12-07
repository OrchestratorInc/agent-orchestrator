# ao task

Hand a task to Orchestrator and learn from the exit code whether the agent
really picked it up. Use it from scripts or from a coding agent outside
Orchestrator, for example when a user says "send this task to Orchestrator".

By default the project's orchestrator receives the task, plans it, and starts
workers. With `--worker`, a single worker session takes it directly; use that
for a small, one-off change.

If Codex refuses the session's model because the signed-in account cannot use
it, the task fails with the models the account lists and the exact
`ao session switch` and `ao send` commands that move the session to one and
resend the brief. When the daemon refuses the model before a session starts,
the fix names the setting the model came from instead: the worker's or
orchestrator's own model in the project's settings when that role sets one
(it overrides the project model), otherwise
`ao project set-config <project> --model <model>`. The fix names a model the
account can use when the agent's model list loads, and the `<model>`
placeholder when it does not.
`ao agent models <agent>` lists the models the agent offers this account.

## Syntax

```
ao task start "<brief>" [flags]
ao task status <task-id> [--json]
ao task wait <task-id> [--until started|done] [--timeout <duration>] [--json]
```

## Flags for `ao task start`

| Flag | Meaning | Default / Required |
|---|---|---|
| `-p, --project string` | Project id | `AO_PROJECT_ID`, then the registered project that contains the current directory |
| `--worker` | Give the task to one worker instead of the orchestrator | Off |
| `--agent string` | Agent for the worker (worker tasks only) | The project's worker agent |
| `--base string` | Base branch for the worker (worker tasks only) | The project's default branch |
| `--wait` | Wait until the task has started, failed, or needs the user | Off |
| `--until started\|done` | With `--wait`: `started` returns once the task has started; `done` waits until it is done, failed or needs the user, and prints the agent's reply | `started` |
| `--timeout duration` | How long `--wait` waits | `120s`; `30m` with `--until done` |
| `--json` | Print `{status, taskId, sessionIds, reason, fix}`, plus `agent`, `model` and `effort` once the session is read (and `reply`, `replyTruncated`, `workers` with `--until done`) | Off |

`ao task wait` takes the same `--until`, `--timeout` and `--json` flags.
`--until` on `ao task start` without `--wait` is a usage error (exit `2`).

On an orchestrator task, `--agent` and `--base` are a usage error (exit `2`): the
orchestrator chooses agents and branches for the workers it starts. Set the
project's defaults with `ao project set-config <id> --worker-agent <agent>
--default-branch <branch>` instead.

`start` also prints the agent, model and effort the session got, and the
setting each one came from when it matches one, for example
`model: opus (project worker model)`. `agent default` means none is set, so the
agent uses its own. On an orchestrator task the values come with no setting: the
project's orchestrator may have been running before the settings changed. With
`--json` each is `{value, source}`, for example
`"model": {"value": "opus", "source": "project worker model"}`; `source` is
empty when no setting matches, and an empty `value` has the source
`agent default` or `pending` (the model is not known yet).

## Exit codes

| Code | Meaning |
|---|---|
| `0` | With `--wait` or `ao task wait`: the task started (`running` or `done`). A one-shot read (`ao task status`, or `start` without `--wait`) also exits `0` while the task is `starting` or `queued`, so read `status` before treating it as started. |
| `1` | The task failed: the session could not start, or the agent's turn failed. Also a lookup that cannot succeed (for example a 404 for the session, during `ao task wait` too), or a status read that failed outside a wait; the output keeps the `taskId`. A transient read error (5xx, daemon briefly unreachable) does not end a wait: it polls again within `--timeout`. A failed status read does not mean the task failed or never started: check the id with `ao task status <task-id>` before submitting again. |
| `2` | Usage error: fix the command (for example pass `--project`). Prints no JSON. |
| `3` | The task is waiting on the user, such as for an approval, or a terminal agent stopped without replying (its turn likely ended on an error such as a usage limit). Ask the user; do not start the task again. |
| `4` | The task was submitted but the wait ended before it was confirmed: `--timeout` ran out (still queued, still starting, workspace setup unfinished, or running for under 5 seconds), or the wait was interrupted (Ctrl-C, SIGTERM, a calling agent's tool timeout). The JSON still has the `taskId`. Do not start it again; follow it with `ao task wait <task-id>`. If `fix` says the brief was typed into a terminal orchestrator but not submitted, submit it in that session first: waiting does not submit it. |
| `5` | Refused by the grant or the agent token: `reason` has `GRANT_REFUSED`, `AGENT_TOKEN_INVALID`, `SERVICE_KEY_FORBIDDEN` or `AO_TOKEN is not an agent token`. Do not retry; tell the user what was refused (`ao whoami` shows the grant). When the JSON has a `taskId` (always for `status` and `wait`; for `start` when the refusal came after the task was submitted), the task was submitted and may still be running. A refused `--dry-run` prints its `Refused.` verdict instead of a task. |

`status` in the JSON is `starting`, `queued` (accepted; the agent runs it after
its current turn), `running`, `done`, `failed`, or `needs_input`. A task counts
as started once its turn has finished, or has stayed running for 5 seconds. Use
a `--timeout` of at least `10s`. A status read that fails for a passing reason
(the daemon briefly unreachable, a 5xx) does not end a wait; it keeps polling
within `--timeout`. A task that was just created keeps its `taskId` even if its
first status read fails.

By default `--wait` and `ao task wait` confirm that the task **started**, not
that it finished: they return once its turn has run for 5 seconds. An approval
the agent asks for after that is not seen by that call. To wait until the agent
is done, add `--until done` (see below) instead of polling `ao task status`.

`ao task wait` follows a task: a brief and the workers it starts. To wait on
sessions you spawned yourself, or for the reply to an `ao send`, use
[`ao session wait`](session.md#ao-session-wait) or `ao send --wait`.

## Waiting until the agent is done (`--until done`)

`ao task wait <task-id> --until done` and `ao task start ... --wait --until done`
keep polling until the task is `done`, `failed` or `needs_input`, or the timeout
(default `30m`) ends. A Chat session whose turn ended while a background task it
started (such as a long shell command) still runs reads `running`, with a reason
naming that task, until the task ends. A background task started once a later
turn of the session began running belongs to that turn and doesn't hold the
earlier task; for a task that started workers every background task counts,
since its later turns may answer those workers' reports. With `--host cloud` the
wait checks neither background tasks nor worker reports, which Orchestrator Cloud
does not report: there `done` means the turns finished, not that a background task
ended or that every worker report reached the orchestrator. Exit codes in this mode:

| Code | Meaning |
|---|---|
| `0` | `done`. The agent's final reply is printed after the status lines (`reply:`, or `reply: (the agent wrote no reply text)`), and `--json` sets `reply`. |
| `1` | `failed`, including an orchestrator task whose only unfinished workers no longer exist (deleted sessions), and a terminal session (the task's own or a worker's) whose agent has reported no activity since it started (`no_signal`, as in `ao session wait`): its activity will never show the task finishing, so check the session `fix` names instead of waiting again. |
| `2` | Usage error (an unknown `--until` value, or `--until` on `start` without `--wait`). |
| `3` | `needs_input`. When the agent (or one of its workers, or the orchestrator answering their reports) waits for an answer or approval, answer in the session `fix` names, then run the same `ao task wait <task-id> --until done` again. When the task's own terminal turn stopped without replying or recorded no turn, waiting again cannot confirm it: check the session `fix` names and judge its work there. When a tracked worker stopped without replying, follow that worker's recovery in `fix`, then keep waiting on the task. Never start the task again. |
| `4` | The wait ended while the task was still `queued`, `starting` or `running` (timeout), or it was interrupted. The task is still in progress: do not start it again; run `ao task wait <task-id> --until done` again. |
| `5` | Refused: the daemon turned the request down because of the caller's agent token, its grant limit or its service key's level (`AGENT_TOKEN_INVALID`, `GRANT_REFUSED` or `SERVICE_KEY_FORBIDDEN`). Retrying won't help; `reason` says which. |

With `--json` the object has three more fields, always present in this mode:

- `reply`: the agent's final reply when `status` is `done` (a Chat turn's last
  agent message, or a terminal session's recorded reply), otherwise `""`.
  Replies longer than 8000 characters keep their start and end around a
  `[... N chars omitted; full entry: <command> ...]` marker that names the
  command printing the full text.
- For a task sent to a Chat orchestrator, `reply` is its last answer on the
  task, including the turns that carry its workers' reports (workers those
  turns start are followed too). Turns for other work in between, such as
  another task's brief, are skipped. A turn shared with other work (a
  person's message the reports were appended to, or reports from another
  task's workers in the same batch) counts for the reply, but workers it
  starts are not followed. Once a report turn has answered a worker's `done`
  report, a turn for other work has started running, and the worker took up
  new work while that turn ran (before the orchestrator's next turn
  started), the worker is done for this task: its later reports and turns
  are not this task's. A turn for other work alone does not release it. A
  worker this task gave another assignment before that turn started running,
  or in a later turn of its own, stays this task's (an approval on that assignment still
  reads `needs_input`), and a turn only queued on the worker does not count.
  The task reads `running` while a report from one of its workers has not
  reached the orchestrator yet (the daemon can hold a report for minutes,
  for example while another task's worker is still active) and while the
  orchestrator is still answering one. It also reads `running` while the
  report list cannot be read (a failed or undecodable read); a read the
  token or grant refuses fails the wait with exit `5` instead, and an older
  daemon without the reports route gets the fixed wait of about 20 seconds.
  The daemon records which orchestrator turn each report went into, so once
  every worker's final report for its latest turn is a `done` report in a
  turn that has finished, the task is `done` at once. A final `needs_input`
  or `stuck` report for the latest turn that was answered needs one more
  poll to agree, since the worker may go on in the same turn and report
  again, and so does a worker with no report for its latest turn. A
  terminal worker is the exception to all of these: its turns cannot be
  told apart, so its reports are not matched to a turn and `done` must hold
  for about 20 seconds. A report the daemon delivered into a turn the
  conversation does not show yet keeps the wait polling until that turn
  appears. An older daemon that does not record that turn gets about
  20 seconds instead. A timeout or interrupt before that confirmation
  exits `4`, not `0`. A report the daemon could not
  deliver (`failed` or `abandoned`) is not waited for: the task can read
  `done`, `reason` names that worker, and `reply` may not reflect its report.
- `replyTruncated`: `true` when `reply` was shortened.
- `workers`: for a task sent to a Chat orchestrator, each worker it started as
  `{sessionId, status, reason, reply, replyTruncated}` (a worker's reply is
  kept to 2000 characters and set only when that worker is `done`); `[]`
  otherwise.

In this mode every `fix` that says to keep waiting names
`ao task wait <task-id> --until done`, so following it keeps waiting for
completion. Control characters are removed from replies; other Unicode is
printed as written.

A terminal (TUI) session whose agent records no turns cannot show that a task
is done. If the wait sees it work and then return to its prompt, it ends with
`needs_input` (exit `3`) and says to check the session, instead of waiting out
the timeout. For a terminal orchestrator's task (`<session>:tui-...`), that
happens once the agent has sat at its prompt for about 20 seconds after working
and still no turn with a reply is recorded for the brief.

That polling works for Chat sessions, which report turns, and for terminal
(TUI) sessions whose agent records its turns (Claude Code does; `ao session
history <id>` shows them). There a task reads `done` once its turn is recorded
with a reply, even if it finished between two polls. A terminal session whose
agent records no turns only shows idle or working; check it with `ao session
get <id>`.

If a terminal agent's turn records no reply and the agent has been back at its
prompt for about 20 seconds, the task reads `needs_input` (exit `3`): the turn
most likely ended on an error, such as a usage limit or a failed request, that
the agent shows only in its own session. Until then the task reads `starting`,
so a wait does not report it as started. When the agent reported the error
(Claude Code does), `reason` quotes it. A model the agent can't use means the
brief never ran: the task reads `failed` (exit `1`), and `fix` names
`ao session switch <id> --model <model>` (`ao agent models <agent>` lists the
models) and the `ao send` that resends the brief. For any other error, open
that session (`fix` names it), resolve the error there, and do not start the
task again. The task keeps
reading `needs_input` after the session records later work (for example a
"continue" typed after the error): that later turn is not proof the task was
done, so check the session and decide.

For a terminal orchestrator, `done` confirms its own turn only: its history
has no records of the workers it started, so check those with `ao session ls
--include-terminated` (finished workers are hidden without it).

A terminal orchestrator that was just started gets about 15 seconds to boot
before the brief is typed into it. If the brief still lands in its terminal
unsubmitted, the command exits `4` with the task id: open that session, submit
the brief, then follow it with `ao task wait`. Do not start the task again.

For a task sent to a Chat orchestrator, the status covers the workers the
orchestrator started for the task, not just its own turn:

- `needs_input` if any of those workers needs the user;
- `running` while the orchestrator or any worker is still working (the reason
  names the busy workers);
- `failed` if a worker failed after the orchestrator finished its turn;
- `done` only when the orchestrator's turn and every worker have finished.

Each worker is read at the turn it is running now (otherwise its latest), so
follow-up work the orchestrator sends it (such as review findings) keeps the
task `running`, and an approval pending on the running turn reads
`needs_input` even when a follow-up is queued behind it. A worker that cannot
be read keeps the task `running` rather than letting it read `done`. If the
orchestrator's turn was retried, only the current attempt's workers can fail
the task. Workers that already existed before the task are not tracked: nothing
records which of them the orchestrator messaged for it.

A terminal (TUI) worker is read from its recorded turns the same way. One whose
agent records no turns never reads `done`, so the task stays `running`; check
that worker with `ao session get <id>`.

## Reading the result

- `fix` is set when the cause is known. For `needs_input` it names the session
  that owns the pending request: the orchestrator when its own turn asks, or
  the worker when a tracked worker asks. Answer in the session `fix` names;
  don't assume it is a worker. When a tracked terminal worker stopped without
  replying, there is no request to answer: `fix` gives that worker's own
  recovery, then says to keep following the task. When the agent is not signed in, it is
  the agent's own login command, for example ``run `claude auth login`, then
  retry``. Show it to the user; signing in is theirs to do.
- `taskId` is the worker's session id, or `<orchestrator-session>:<turn>` for a
  task sent to a Chat orchestrator. A terminal (TUI) orchestrator's task id is
  `<orchestrator-session>:tui-<unix ms>-<length>-<hash>`: the first turn that
  session recorded from when the brief was sent that carries this brief.
  Other work recorded after the send is never taken for the task, and session
  activity alone never confirms it. A very long brief is recorded shortened.
  The brief's first record wins: once a complete record of it appears, an
  earlier shortened record that agrees with it is its turn, and shortened
  records that disagree were another brief. Without a complete record, if two
  different shortened records match it, the task stays `starting` rather than
  guess, so check the session. `taskId` is empty when no task id could be reported. That
  is not proof that no task exists: if the reason says the daemon accepted the
  task without a turn id, or that delivery could not be confirmed, the task may
  still run, so check the session (`ao session history <id>`) before starting it
  again.
- `sessionIds` lists the session that runs the task and any workers the
  orchestrator started for it; their state is part of `status`.
- A task that finished stays `done` after its session or a worker is archived
  (normal cleanup after a merge). Only a session archived before its turn
  finished makes the task `failed`.
- A chat task id whose turn is not in the session's history (a typo, or an id
  from another session) fails once the CLI has read back to the start of that
  history; before that (a long history beyond its paging limit) it reads
  `starting` and a wait times out with exit 4. Check the id `ao task start`
  printed.
- A terminal session is judged by its recorded turns when its agent records
  them. Without them it is never `done`: if `ao task wait` sees a terminal
  worker (followed by its session id) working and then back at its prompt, it
  reports `running` (started), because that work may predate the task; check
  the session with `ao session get <id>`. A terminal orchestrator's task is
  never confirmed that way: activity cannot show that it took the brief.
  Without a matching recorded turn the status follows the session: a blocked
  session reads `needs_input` (check it for an approval prompt), an exited or
  archived one reads `failed`, and otherwise it stays `starting`, so the wait
  can end with exit `4`.
- If the reason says delivery could not be confirmed, check `ao session ls` or
  `ao session history <id>` before starting the task again, so it does not run
  twice.

## Examples

```bash
# Send a task to the orchestrator and wait until it has started
ao task start "Fix the failing login test" --wait --json
```

```bash
# Wait until the agent is done and print its reply
ao task start "Add a unit test for parseDate" --wait --until done --json
# Exit 4 means still in progress: wait again with the taskId it printed
# (such as my-app-orchestrator:t5), never start it again
ao task wait <taskId> --until done --json
```

```bash
# A small one-off change for a single worker on a specific agent
ao task start "Bump the lodash version" --worker --agent codex --wait --json
```

```bash
# Check on a task later
ao task status my-app-orchestrator:7a1f0c2e --json
ao task wait my-app-3 --timeout 5m
```
