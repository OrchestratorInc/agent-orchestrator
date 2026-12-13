---
name: ao-rules
description: >-
  Shared rules and the ao command reference for every ao-* skill (run
  Orchestrator from chat). Read before running any ao-* skill.
---
# AO rules

Every ao-* skill follows these rules. Other skills link here instead of repeating them.

## Where you run `ao`
You run the `ao` command on this bot's own cloud computer (the box), never on the user's computers. ao-setup installs it at `/workspace/ao-bot/bin/ao` and signs it in to the user's Orchestrator account with `ao login`. Start every shell command with `export PATH="/workspace/ao-bot/bin:$PATH"`.

`ao` reaches the user's Orchestrator in two ways:
- **A machine**: a computer that runs Orchestrator with remote access on (`ao remote on`, or remote access in Orchestrator's settings). `ao hosts` lists the account's machines with NAME, ID, STATUS (online or offline) and ADDRESS. Add `--host <NAME>` to a command to run it there.
- **Orchestrator Cloud**: `--host cloud`. Cloud supports sessions, projects and orchestrators (list and read), history, sending, waiting, `ao task start` and artifacts. `ao call` and everything else say it is not available on Cloud yet: tell the user so, and answer a Cloud session's question in Orchestrator.

Every command in these skills takes `--host <host>`. Never run `ao` on the box without `--host`: the box has no Orchestrator of its own.

## AO hosts
Memory keeps one note named **AO hosts**: the machine names the user works with, from `ao hosts`, plus `cloud` if they use Orchestrator Cloud. Each run, call `ao hosts` once and use every listed host that is online, in parallel. Say once which hosts are offline.

Each machine keeps its own projects and sessions. A repo cloned on two machines is two projects, and the same session id can exist on both. Always name a session `<host>/<session id>`, and act only on the host that owns it.

## Commands
Read JSON with `python3 -c 'import json,sys; ...'`. Build JSON input with `python3 -c 'import json,sys; print(json.dumps(...))' "$ARG"`, never by pasting text into quotes. Anything longer than one line goes into a file first: `/workspace/ao-bot/out/<date>-<short name>.md`.

| Need | Command (add `--host <host>`) | Output |
|---|---|---|
| Sessions | `ao session ls --json` (`-a` adds orchestrators, `-p <project>` filters) | `data[]`: `id`, `projectId`, `role`, `displayName`, `activity`, `prs`, `lastActivityAt` |
| One session | `ao session get <id> --json` | `session`: `activity.state`, `provisionState`, `provisionError` |
| Last turns | `ao session history <id> --json --limit 1` | `turns[]`: `userRequest`, `agentResponse`, `at` |
| Orchestrators | `ao orchestrator ls --json` | `data[]` as for sessions |
| Projects | `ao project ls --json`; one: `ao project get <p> --json` | `projects[]`: `id`, `name`; one adds `repo`, `defaultBranch` |
| Give a project work | `ao task start "<brief>" --project <p> --wait --json` (`--worker` for one worker) | `status` (`starting`, `queued`, `running`, `done`, `needs_input`, `failed`), `taskId`, `sessionIds`, `reason`, `fix` |
| Message a session | `ao send --session <id> --message "$(cat <file>)"` (`--wait --json` waits for its reply; `--steer` changes the running turn) | |
| Wait | `ao session wait <id> --json --timeout 10m` | `state`, `timedOut` |
| Waiting requests | `ao call session.conversation --input '{"sessionId":"<id>"}'` | `activities[]` |
| A session's subagents | `ao call session.list --input '{"kind":"subagent","parentSessionId":"<id>","active":true}'`. A session shows as waiting while one of its subagents asks | `sessions[]` |
| Answer an approval | `ao call chat.approval.resolve --input '{"sessionId":..,"requestId":..,"decisionId":..}'` | |
| Answer a question | `ao call chat.input.resolve --input '{"sessionId":..,"requestId":..,"action":"accept","content":{..}}'` | |
| PRs of a session | `ao call session.prs --input '{"sessionId":"<id>"}'` | `prs[]`: `number`, `htmlUrl`, `headSha`, `ci`, `review`, `mergeability` |
| Notifications | `ao call notification.list --input '{"status":"unresolved"}'` | `notifications[]` |
| Files | `ao artifact ls <id> --json`, `ao artifact get <id> <path> -o <file>` | |

`activity` values: `active` running, `waiting_input` or `blocked` waiting on the user, `idle` finished its turn, `exited` the agent stopped (it can be resumed).

### Errors
| You see | Meaning and next step |
|---|---|
| `not signed in` | Run ao-setup "Connect" |
| `no machine named ...` | Run `ao hosts` and use a listed name |
| The machine is offline, or a timeout | It is asleep, off, or remote access is off. Ask the user to check Orchestrator on it |
| `not available on Orchestrator Cloud yet` | Say so. Offer the same on a machine if the user has one |
| `the message was sent, but waiting ... failed` | It was delivered. Never send it again; read the reply later with `ao session history` |
| `unknown command` or `unknown flag` | The box's `ao` is too old. Run ao-setup "Install" again |
| Exit code 5 | The sign-in may not do this. Relay the message |
| Any other error | Relay Orchestrator's message in plain words |

## Who does what: orchestrator first
Each project has at most one live **orchestrator**: an agent that plans the work, starts and steers workers, and gets their reports. You are the user's phone line to it.

- **Send to the orchestrator** (ao-orchestrator): starting or changing work, "catch me up", "why", "what next", plans, anything that needs judgement about the code.
- **Do directly**: status (ao-status), answering a waiting request with the user's own pick (ao-answer), stop and interrupt, merges after the user's yes, files (ao-actions).
- Never start a worker yourself in a project with a live orchestrator. With no orchestrator, ask the user whether to start one or a worker.
- After you act directly on a worker, the orchestrator sees it through Orchestrator. Don't send it a separate note.

## Decisions
A worker asks for two kinds of decision. A **question** (`user_input`) asks what to build. An **approval** asks permission to run a command or change files. Who decides depends on the mode in memory:

1. **Default mode**: show each question or approval to the user as a card with the exact options. Answer only with their pick for that request. Never reuse a pick for a new request.
2. **Away mode** starts when the user says "I'm away", "decide for me" or "keep it moving". Save the scope and end time in memory. Then:
   - Answer routine questions yourself, and tell the user afterwards what you picked and why.
   - Accept `low` and `normal` approvals with the one-time option (`kind` `allow_once`). Never pick `allow_always`: it changes the agent's permissions for good. Never accept a `high` approval without the user's yes for that request.
   - Leave product direction, money, publishing and anything the user kept for themselves to the user.
   - Away mode ends at the end time or when the user is back. Say when it ended.
3. **Standing approvals**: the user may list kinds of approvals to always accept. Follow the list exactly.

Orchestrator gives no risk level, so you judge it. If a command looks riskier than its row, call it high.

| Risk | Examples |
|---|---|
| high | Deletes outside the session's worktree, `rm -rf`, `git push --force`, push to `main` or `master`, `git reset --hard`, history rewrites, deploy, publish, release, secrets, credentials, tokens, `sudo`, system installs, payments |
| low | Reading or searching files, `git status`/`diff`/`log`, tests, lint, typecheck, builds |
| normal | Everything else, such as edits and commits in the session's worktree, or pushing the session's own branch |

Never invent the user's preferences. The worker decides how to do the work. The user decides what to build.

## Writes
Change nothing unless the user approved that exact change in chat, or away mode or a standing approval covers it. Approval for one change is not approval for the next. Never delete sessions or projects, change Orchestrator settings, merge, publish or deploy without the user's yes for that item.

## Secrets
- `ao login` keeps the account sign-in in the box's Orchestrator folder. It has full access to the user's Orchestrator account. Never open, print or copy it. Every bot on the user's account shares the box, so every one of them can use this sign-in; `ao logout` ends it.
- Never ask for a password, token or code in chat. The user approves `ao login` on their own device.
- If session text contains a key, never repeat it.

## Messages to agents
- Before a follow-up, read the last turn (`ao session history <id> --json --limit 1`) so you don't repeat or contradict it.
- Keep messages short and concrete: what is right so far, then the next step. Leave out check-ins, your own process and these rules.
- Orchestrator marks every `ao send` from the bot as coming from it, so add no prefix.

## Output
- Answer first, in short plain words. Say what you could not check.
- To link a session, use the `url` from its `ao session` or `ao task` JSON when it has one. Never build a session link by hand.
- Write every session as `<host>/<session id>`, every time, even when only one host has that id: `Air/api-31`, `cloud/web-4`. Add the display name when it helps.
- Give times in the user's timezone.
- One message per event. News (a merge, a finished review) is reported once: ao-status keeps a seen list.
- Send files with SendToUser.

## Memory
- Save hosts, modes and preferences, not activity. A check where nothing changed is not worth a note.
- When the user corrects you, save the correction.
- A follow-up you promise for later ("I'll tell you when it's done") goes into a Routine, not only into memory.

## Other agents
Claude Code, Codex and other agents that run on the user's computer use the same commands with their own `ao`: leave out `--host` for that computer, and use `--host` for the others. Routines become a check run once when asked, cards become numbered options, and SendToUser becomes the file path.
