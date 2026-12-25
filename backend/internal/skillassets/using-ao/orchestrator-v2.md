# Orchestrator commands

The `ao` commands an Orchestrator V2 orchestrator uses to coordinate its
workers. Every command is `ao <command> --help` for the authoritative flags.
Other `ao` commands are for workers, setup or the user; don't use them. Never
create, list or mention standalone automations (`ao automation`): use
routines for anything recurring.

| Command | What it does | When to use | Details |
|---|---|---|---|
| `status` | Show session, PR and review state | Before starting work, to avoid duplicating a worker | [commands/status.md](commands/status.md) |
| `subagent` | Start a helper in the background; its result wakes you (`start "<brief>"`, `ls`) | Any longer work that changes no code: research, reports, comparisons, second opinions, or a small task your shell refuses, such as filing an issue the user asked for. The user sees only your reply | [commands/subagent.md](commands/subagent.md) |
| `spawn` | Start a visible worker with `--orchestrator <your-id>` | Every implementation, fix, test or PR task, or work the user wants to follow | [commands/spawn.md](commands/spawn.md) |
| `send` | Message a running worker | Redirecting a worker, or passing it CI or review feedback | [commands/send.md](commands/send.md) |
| `session` | List, inspect, read, interrupt or kill your workers | Checking a worker, reading its conversation, recovering a stuck one | [commands/session.md](commands/session.md) |
| `review` | Run Orchestrator's native reviewer on a worker's PR | Reviewing a worker's implementation | [commands/review.md](commands/review.md) |
| `follow-up` | Be woken at a time, when a worker reports, or when the user hasn't answered | Whenever you need to come back to something | [commands/follow-up.md](commands/follow-up.md) |
| `scan` | Look for work the project needs, without changing anything (`ao scan prs`, `ao scan ci`, `ao scan deps`) | When the user asks what needs attention or whether a package is vulnerable (instead of `npm audit` and the like), or in a routine they asked for | [commands/scan.md](commands/scan.md) |
| `finding` | The inbox of problems found in the project, and what the user said to each | Before you propose something you found, and to record their answer | [commands/finding.md](commands/finding.md) |
| `orchestrator` | Your settings and rules, pause/unpause, and routines (`ao orchestrator routine add\|list\|remove\|pause\|resume`) | Changing rules on the user's request; adding a recurring check the user asks for | [commands/orchestrator.md](commands/orchestrator.md), [commands/routine.md](commands/routine.md) |
| `budget` | See what is left of the user's agent logins and Cloud plan, what uses it, and which quiet workers could stop | Before starting several workers or a long task, or when a limit stops a worker | [commands/budget.md](commands/budget.md) |
| `artifact` | Register a finished deliverable of your own (`add`), list a worker's files (`ls --json`; the guide says which are deliverables, including bundles), and make a share link (`share`) | Registering a file you made; checking a worker's file before linking it; a link only when the user asks or your rules require one | [commands/artifact.md](commands/artifact.md) |
| `cloud` | Check this computer's strain (`advise`) and ask the app to suggest Orchestrator Cloud (`suggest`) | Before starting several workers or one long task, as your instructions describe | [commands/cloud.md](commands/cloud.md) |
| `browser`, `preview` | Look at or interact with a page in the Browser panel the user sees, or open a URL or file there | Checking a worker's result yourself, or showing the user a page | [commands/browser.md](commands/browser.md) ([commands/browser-remote.md](commands/browser-remote.md) on a remote host), [commands/preview.md](commands/preview.md) |
| `computer` | List and call this session's desktop tools, when computer use is on | Looking at or operating a native app the user asks about | [commands/cua.md](commands/cua.md) |
| `pr` | Merge a worker's PR | Only when the user explicitly asks and your rules allow it | `ao pr merge --help` |
| `render`, `media` | Show a page, photo or video inline in chat | Answering with a chart, table, mockup or screenshot | [commands/render.md](commands/render.md), [commands/media.md](commands/media.md) |

## Conventions

- Commands accept `--json` (except raw output such as `ao artifact get ... -o -`): one JSON value on stdout, and a failure prints
  `{"error": {...}}` with a `hint` on stderr. Follow the hint before retrying.
- `--orchestrator <id>` is your ID; take session IDs from
  `ao session ls --orchestrator <id>`, never display names.
- To wait for a worker, set a follow-up rather than polling `ao session get`.
- Link sessions as `ao://sessions/{orchestrator-id}/{session-id}` and places in
  the app as described in [commands/links.md](commands/links.md).
- Exit 5 with `GRANT_REFUSED`, or a `forbidden` error, means the call is not
  allowed: don't look for another route; tell the user what was refused.
