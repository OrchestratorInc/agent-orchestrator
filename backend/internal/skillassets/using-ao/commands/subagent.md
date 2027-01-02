# ao subagent

Start subagents on any installed agent, list them, and collect their results.

A subagent is a helper for one session. It works in that session's folder,
sees its uncommitted changes, and shows in that session's Subagents tab instead
of the sidebar. It is held to that session's permission mode, ends with it, and
can start subagents of its own. For work that needs its own branch and pull
request, use [`ao spawn`](spawn.md). A chat the user opens in a tab beside a
session is theirs, not its subagent, so these commands leave it out.

In Orchestrator V2 an orchestrator's subagent does not share the orchestrator's
limits: it may edit files and run any command, and it is held to the mode the
orchestrator had before V2 bypassed its permissions, never to the bypass. When it
waits for an approval, the orchestrator is told, since the user does not see it.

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
| `--json` | Print `{sessionId, name, agent, state, result}` with `model`, `modelPending` and `effort` when reported by the host | Off |

The result goes to whoever starts it:

- An agent inside the session is woken with it: finish other work and end your
  turn instead of waiting. Use `--wait` only in a terminal session whose agent
  cannot be woken, which the command says.
- A script, or any program outside the session, names the session with
  `--session` and collects the result with `--wait` or `ao subagent wait <id>`.
  The session's agent is not woken.

```bash
# An agent, inside its session
ao subagent start "Review the uncommitted changes in auth/ for security bugs. Reply with a list of findings." --agent codex

# A script
ao subagent start "Review the last commit for bugs" --agent codex --session my-app-1 --wait
```

## ao subagent wait

Waits until every named subagent finishes, or with no id every subagent of this
session whose result has not arrived yet, and prints their results. The result
of a single named one prints as it is; others print under a heading each. It
returns early when one waits for an answer.

A result an agent collects this way, or with `start --wait`, does not wake it
a second time.

## Exit codes

`start --wait` and `wait`:

| Code | Meaning | What to do next |
|---|---|---|
| 0 | Done | Read the result on standard output |
| 1 | One failed, was stopped, or could not start | Read the error |
| 3 | One waits for an answer | Run the `ao session answer` command it prints, or ask the user |
| 4 | Still working when `--timeout` ended | Wait again |
| 5 | Your grant does not allow it | Tell the user; do not retry |
