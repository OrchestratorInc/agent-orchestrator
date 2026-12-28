# ao task

Hand a task to Orchestrator and learn from the exit code whether the agent
really picked it up. Use it from scripts or from a coding agent outside
Orchestrator, for example when a user says "send this task to Orchestrator".

By default the project's orchestrator receives the task, plans it, and starts
workers. With `--worker`, a single worker session takes it directly; use that
for a small, one-off change.

If `--worker` returns [`WORKER_LIMIT_REACHED`](spawn.md), keep the brief and
retry after a local worker is archived. The task was not queued.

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
| `--agent string` | Agent for the worker (only with `--worker`) | The project's worker agent |
| `--base string` | Base branch for the worker (only with `--worker`) | The project's default branch |
| `--wait` | Wait until the task has started, failed, or needs the user | Off |
| `--timeout duration` | How long `--wait` waits | `120s` |
| `--json` | Print `{status, taskId, sessionIds, url, reason, fix}`, plus `agent`, `model` and `effort` once the session is read | Off |

Without `--worker`, `--agent` and `--base` are a usage error (exit `2`): the
orchestrator chooses agents and branches for the workers it starts. Set the
project's defaults with `ao project set-config <id> --worker-agent <agent>
--default-branch <branch>` instead.

`start` also prints the agent, model and effort the session got, and the
setting each one came from when it matches one, for example
`model: opus (project worker model)`. `agent default` means none is set, so the
agent uses its own. Without `--worker` the values come with no setting: the
project's orchestrator may have been running before the settings changed. With
`--json` each is `{value, source}`, for example
`"model": {"value": "opus", "source": "project worker model"}`; `source` is
empty when no setting matches, and an empty `value` has the source
`agent default` or `pending` (the model is not known yet).

With `--host cloud`, a new worker uses `--agent` first, then the project's
worker agent. A new orchestrator uses the project's orchestrator agent.
If neither the command nor the project names an agent, the CLI checks
valid default connections in order of preference, starting with `codex`,
then `claude-code`, `cursor`, and `opencode`. To use `agy`, select it in the
project settings or pass `--worker --agent agy`. A refusal for a named agent
ends the request. Reconnecting that agent may be necessary.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | With `--wait` or `ao task wait`: the task started (`running` or `done`). A one-shot read (`ao task status`, or `start` without `--wait`) also exits `0` while the task is `starting` or `queued`, so read `status` before treating it as started. |
| `1` | The task failed: the session could not start, or the agent's turn failed. Also a lookup that cannot succeed (for example a 404 for the session, during `ao task wait` too), or a status read that failed outside a wait; the output keeps the `taskId`. A transient read error (5xx, daemon briefly unreachable) does not end a wait: it polls again within `--timeout`. A failed status read does not mean the task failed or never started: check the id with `ao task status <task-id>` before submitting again. |
| `2` | Usage error: fix the command (for example pass `--project`). Prints nothing on stdout; with `--json` the error is the usual `{"error": ...}` line on stderr. |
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

`--wait` and `ao task wait` confirm that the task **started**, not that it
finished: they return once its turn has run for 5 seconds. To wait until it
finished, run `ao task wait <task-id> --until done` (default `--timeout`
`30m`). It returns `done` with the orchestrator's final reply (`reply` in
`--json`), or `failed` or `needs_input` as soon as one appears; a timeout
exits `4`. It needs a Chat session on this computer or a remote host: it
exits `2` on Orchestrator Cloud or for a terminal (TUI) task, and `1` on a host
too old to record which turn a worker report was delivered into (update the
host).

Over MCP, the `session_wait` tool with `until: "done"` uses the same rule for
the session's latest task. Each session in its answer has `taskStatus`,
`reason`, `fix` and, when done, `reply`. One call waits at most 110 seconds;
on `timedOut: true`, call it again.

`ao task status` works for Chat sessions, which report turns, and for terminal
(TUI) sessions whose agent records its turns (Claude Code does; `ao session
history <id>` shows them). There a task reads `done` once its turn is recorded
with a reply, even if it finished between two polls. A terminal session whose
agent records no turns only shows idle or working; check it with `ao session
get <id>`.

If a terminal agent's turn records no reply and the agent has been back at its
prompt for about 20 seconds, the task reads `needs_input` (exit `3`): the turn
most likely ended on an error, such as a usage limit or a failed request, that
the agent shows only in its own session. Until then the task reads `starting`,
so a wait does not report it as started. Open that session (`fix` names it),
resolve the error there, and do not start the task again. The task keeps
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
- `done` only when the orchestrator's turn and every worker have finished, no
  report from those workers is still on its way to the orchestrator, the
  orchestrator turns those reports started have finished (their workers
  count too), and none of these sessions has a background task running.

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
- For the PR a worker opened, run `ao session get <id> --json` on the ids in
  `sessionIds` and read `session.prs[].url`.

## Examples

```bash
# Send a task to the project's orchestrator and wait until it has started
ao task start "Fix the failing login test" --wait --json
```

```bash
# A small one-off change for a single worker on a specific agent
ao task start "Bump the lodash version" --worker --agent codex --wait --json
```

```bash
# Check on a task later
ao task status my-app-orchestrator:7a1f0c2e --json
ao task wait my-app-3 --timeout 5m
ao task wait my-app-orchestrator:7a1f0c2e --until done --json
```
