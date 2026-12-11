# ao subagent

Start subagents on any installed agent, list them, and collect their results.

A subagent is a helper for one session. It works in that session's folder,
sees its uncommitted changes, and shows in that session's Subagents tab instead
of the sidebar. It is held to that session's permission mode, ends with it, and
can start subagents of its own up to 3 deep. For work that needs its own branch
and pull request, use [`ao spawn`](spawn.md).

## Syntax

```
ao subagent start "<brief>" [flags]
ao subagent ls [session-id] [-p <project>] [--include-terminated] [-q] [--json]
ao subagent wait [id]... [--timeout 10m] [--json]
```

A subagent is a session, so these take its id too:

| To | Run |
|---|---|
| Follow up | `ao send --session <id> --message "<text>"` |
| Read what it did | `ao session history <id>` |
| Answer its question | `ao session answer <id>` |
| Stop its turn | `ao session interrupt <id>` |
| End it | `ao session kill <id>` |

## ao subagent start

The subagent knows only the brief, so write a complete one. `-` reads the brief
from standard input.

| Flag | Meaning | Default / Required |
|---|---|---|
| `--agent string` | Agent to run, from `ao agent ls`; it must support Chat | The session's agent |
| `--model string`, `--effort string` | Model and reasoning effort | The agent's |
| `--permission string` | `default`, `accept-edits`, `auto`, or `bypass-permissions`; never looser than the session's | The session's |
| `--name string` | A few words that name the task | The brief's first line |
| `--worktree` | Its own worktree at the session's last commit, without uncommitted changes | Off |
| `--session string` | Session to start it for | This session |
| `--wait` | Wait for its result and print it | Off |
| `--timeout duration` | With `--wait`, give up after this long | `10m` |
| `--json` | Print `{sessionId, name, agent, state, result}` | Off |

Without `--wait`, the result arrives in the session on its own: finish other
work and end your turn instead of waiting. Use `--wait` in a script, or in a
terminal session whose agent cannot be woken, which the command says.

```bash
ao subagent start "Review the uncommitted changes in auth/ for security bugs. Reply with a list of findings." --agent codex
```

## ao subagent wait

Waits until every named subagent finishes, or with no id every subagent of this
session whose result has not arrived yet, and prints their results. The result
of a single named one prints as it is; others print under a heading each. It
returns early when one waits for an answer.

A result collected this way, or with `start --wait`, does not arrive in the
session a second time.

## Exit codes

`start --wait` and `wait`:

| Code | Meaning | What to do next |
|---|---|---|
| 0 | Done | Read the result on standard output |
| 1 | One failed, was stopped, or could not start | Read the error |
| 3 | One waits for an answer | Run the `ao session answer` command it prints, or ask the user |
| 4 | Still working when `--timeout` ended | Its result still arrives in the session, or wait again |
| 5 | Your grant does not allow it | Tell the user; do not retry |
