---
name: ao-rules
description: >-
  Shared rules and the Orchestrator connector's tool reference for every ao-*
  skill (run Orchestrator from chat). Read before running any ao-* skill.
---
# AO rules

Every ao-* skill follows these rules. Other skills link here instead of repeating them.

## How you reach Orchestrator
You use the tools of the **Orchestrator** connector. ao-setup adds it. When the user presses Connect, they sign in to Orchestrator, tick the computers you may use, and press Allow. The connector then holds an operate-level Orchestrator Cloud key. With it you can read, start, message and answer sessions on the ticked computers and in Orchestrator Cloud. You can't merge or delete anything for good, and Orchestrator may refuse to end a session for it.

Every tool takes `host`:
- **A computer**: its id or exact name from `host_list`. It needs Orchestrator running with remote access on.
- **Orchestrator Cloud**: leave `host` out.

If the bot has more than one Orchestrator connector, use the one named in the **AO hosts** note.

## AO hosts
Memory keeps one note named **AO hosts**: the connector's name, the computer names from `host_list`, and `cloud` if the user has Cloud projects (`project_list` without `host` lists some). Each run, call `host_list` once and use every listed computer that is online, plus Cloud, in parallel. Say once which computers are offline.

Each computer keeps its own projects and sessions. A repo cloned on two computers is two projects, and the same session id can exist on both. Always name a session `<host>/<session id>`, and act only on the host that owns it.

## Tools
| Need | Tool (add `host`) | Returns |
|---|---|---|
| Computers | `host_list` | `id`, `name`, `status` |
| Projects | `project_list` | `projects[]`: `id`, `name` |
| Sessions | `session_list` (`projectId`, `kind` `worker` or `orchestrator`, `active` true for live ones; follow `nextCursor`) | `sessions[]`: `id`, `displayName`, `activity`, `kind`, `projectId`, `branch`, `isTerminated`, `provisionState`, `provisionError`, `url`, `ownerName`, `error` |
| One session | `session_get` | the same fields, plus `pending[]` |
| Turns | `session_read` (`limit` up to 50, `offset`) | `total`, `turns[]` newest first: `userRequest`, `agentResponse`, `at`, `unfinished` |
| Start work | `session_spawn` (`projectId`, `prompt`, `kind`, `harness`, `effort`, `displayName`, `requestId`) | the new session with its `id` and `url` |
| Message a session | `session_send` (`sessionId`, `message`; `steer` changes the running turn) | |
| Wait | `session_wait` (`sessionIds`, `timeoutSec` up to 50; call again on `timedOut`) | `timedOut`, `sessions[]` |
| Waiting requests | `pending_list` (`sessionId`) | `pending[]`: `requestId`, `activityKind` (`approval` or `user_input`), `summary`, `detail` |
| Answer one | `pending_respond` (`sessionId`, `requestId`, `confirmed` true, then `decisionId`, or `action` with `content`) | |
| PRs of a session | `pr_status` | `prs[]`: `number`, `title`, `htmlUrl`, `state`, `headSha`, `ci.state`, `review.decision`, `mergeability.state` |
| Reviews (computers) | `review_trigger`, `review_list`, `review_cancel` | |
| Interrupt the turn | `session_interrupt` | |
| End a session | `session_stop` (`confirmed` true) | |
| Bring an ended session back | `session_restore` | |
| Files | `artifact_list`, `artifact_get` (text up to 48 KB; open anything else from the session's `url`) | |
| Coding agents | `capabilities` | `installed[]`: `id`, `label`, `authStatus` |
| Usage and limits (computers) | `usage` (`days`) | `accounts[]`, `usage[]` |
| Schedules | `automation_list`, `automation_create`, `automation_update`, `automation_run`, `automation_runs` | |
| Events | `webhook_register`, `session_claim` | ao-setup "Event webhook" |

Pass a stable `requestId` to `session_spawn`, so a retry never starts a second session.

`activity` values: `active` running, `waiting_input` or `blocked` waiting on the user, `idle` finished its turn, `exited` the agent stopped.

A running request: on Cloud, `session_read` lists only turns that ended, so a running request isn't there yet and `unfinished` marks a turn that was interrupted or failed. On a computer, the running request is the first turn, marked `unfinished`. The **newest ended turn** is the first one listed, except on a computer when the first is `unfinished` and the session's `activity` is not `idle` or `exited`: then it is the second.

`session_read` shortens long text: it keeps the start and ends it with `[cut: N more bytes]`. The more turns in one call, the shorter each text (50 turns: 200 bytes). For more, read that turn alone, `limit` 1 with its `offset`: up to 6,000 bytes. A different `at` means a newer turn moved the offsets: read the list again. Still cut: the end is missing, so never treat it as the whole request or the end of the reply. Say so and link the session's `url`.

### Errors
| You see | Meaning and next step |
|---|---|
| No Orchestrator tools, or "not connected" | Run ao-setup "Connect" |
| This key is operate, and the action needs manage | This connection can't do that. Tell the user to do it in Orchestrator |
| The computer is offline, or a timeout | It is asleep, off, or remote access is off. Ask the user to check Orchestrator on it |
| A computer is missing from `host_list` | It wasn't ticked when the connector was connected. The user ticks it: ao-setup "Add a computer" |
| The message was sent but waiting failed | It was delivered. Never send it again; read the reply later with `session_read` |
| This session runs in Terminal UI mode | `session_read` has no turns for it. Go on without them and link its `url` |
| Unknown tool | This Orchestrator Cloud doesn't have it yet. Say so |
| Any other error | Relay Orchestrator's message in plain words |

## Who does what: orchestrator first
Each project has at most one live **orchestrator**: an agent that plans the work, starts and steers workers, and gets their reports. You are the user's phone line to it.

- **Send to the orchestrator** (ao-orchestrator): starting or changing work, "catch me up", "why", "what next", plans, merges after the user's yes, anything that needs judgement about the code.
- **Do directly**: status (ao-status), answering a waiting request with the user's own pick (ao-answer), interrupt, files (ao-actions).
- Never start a worker yourself in a project with a live orchestrator. With no orchestrator, ask the user whether to start one or a worker.
- After you act directly on a worker, the orchestrator sees it through Orchestrator. Don't send it a separate note.

## Decisions
A worker asks for two kinds of decision. A **question** (`user_input`) asks what to build. An **approval** asks permission to run a command or change files.

1. Show each question or approval to the user as a card with the exact options. Answer only with their pick for that request, and set `confirmed` true only then. Never reuse a pick for a new request, and never answer one yourself.
2. **Away mode** starts when the user says "I'm away" or "keep it moving". Save the scope, start time and end time in memory. Questions and approvals still wait for the user. Collect them, keep routine reports short, and send one summary when the user is back or the end time passes.

Orchestrator gives no risk level, so you judge it. Show it on the card. If a command looks riskier than its row, call it high.

| Risk | Examples |
|---|---|
| high | Deletes outside the session's worktree, `rm -rf`, `git push --force`, push to `main` or `master`, `git reset --hard`, history rewrites, deploy, publish, release, secrets, credentials, tokens, `sudo`, system installs, payments |
| low | Reading or searching files, `git status`/`diff`/`log`, tests, lint, typecheck, builds |
| normal | Everything else, such as edits and commits in the session's worktree, or pushing the session's own branch |

Never invent the user's preferences. The worker decides how to do the work. The user decides what to build.

## Writes
Change nothing unless the user approved that exact change in chat. Approval for one change is not approval for the next. Never change Orchestrator settings, merge, publish or deploy without the user's yes for that item.

## Secrets
- The connector's key stays in Grok. You never see it. The user ends it by removing the connector or revoking it in Orchestrator (Settings › API keys).
- Never ask for a password, token or code in chat. The user signs in on Orchestrator's own page.
- A webhook key never goes into a tool call or the chat: ao-setup "Event webhook" sends it from the box's shell.
- If session text contains a key, never repeat it.

## Messages to agents
- Before a follow-up, read the last turn (`session_read` with `limit` 1) so you don't repeat or contradict it.
- Keep messages short and concrete: what is right so far, then the next step. Leave out check-ins, your own process and these rules.
- Orchestrator marks every message from the connector with its key's name, so add no prefix.

## Output
- Answer first, in short plain words. Say what you could not check.
- To link a session, use the `url` from its tool result. Never build a session link by hand.
- Write every session as `<host>/<session id>`, every time, even when only one host has that id: `Air/api-31`, `cloud/web-4`. Add the display name when it helps.
- Give times in the user's timezone.
- One message per event. News (a merge, a finished review) is reported once: ao-status keeps a seen list.
- Send files with SendToUser. Write files on the box under `/workspace/ao-bot/out/`.

## Memory
- Save hosts, modes and preferences, not activity. A check where nothing changed is not worth a note.
- When the user corrects you, save the correction.
- A follow-up you promise for later ("I'll tell you when it's done") goes into a Routine, not only into memory.
