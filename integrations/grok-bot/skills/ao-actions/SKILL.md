---
name: ao-actions
description: >-
  Direct actions on one Orchestrator session or PR: interrupt, stop, restore,
  rename, merge a PR through its orchestrator, start a review, send a
  session's files, start one worker, and recurring Orchestrator automations.
  Use for "stop <session>", "merge <PR>", "review <session>'s PR", "send me
  what <session> made", "every night, ...".
---
Follow the ao-rules skill. Find the session first (`<host>/<session id>`), and pass its `host` to every tool. "Yes" means the user's yes for that exact action in this chat.

| Ask | Do | Yes needed |
|---|---|---|
| Stop what it's doing now | `session_interrupt` | No |
| End the session | `session_stop` with `confirmed` true. Refused while the connector's key is operate: tell the user to end it in Orchestrator | Yes |
| Resume a stopped agent | Not possible from here: ask the user to resume it in Orchestrator | |
| Restore an ended session | `session_restore` (an ended orchestrator can't come back while its project has another live one) | Yes |
| Rename it | `session_rename` | Yes |
| Continue it in a new session | `session_fork` with a new `requestId` | Yes |
| Merge a PR | see "Merge" | Yes, per PR |
| Start Orchestrator's reviewer on a session's PR (computers) | `review_trigger`; `review_list` shows the verdicts | Yes |
| A session's files | see "Files" | No |
| Start one worker directly | `session_spawn` with `kind` `worker` and a new `requestId` | Yes |
| Recurring agent work | see "Automations" | Yes |

Start a worker directly only when the project has no orchestrator and the user doesn't want one (ao-rules "orchestrator first"). Screenshots of a session's browser and keeping a computer awake work only on that computer: ask its orchestrator (ao-orchestrator), or the user, in Orchestrator.

## Merge
`pr_status` for the session. Tell the user the PR link (`htmlUrl`), checks (`ci.state`), review decision and whether it can merge (`mergeability.state`). Never merge on failing checks or `conflicting` without the user saying so for that PR.

The connector can't merge. On yes, ask the project's orchestrator to (ao-orchestrator "Send"): "The user approved merging <htmlUrl> at commit <headSha>. Merge it only if its head is still that commit; if it changed, don't merge and say so." Relay its reply.

## Files
`artifact_list` lists the session's files with `path`, `kind` and `size`, plus the session's `url`. For a text file up to 48 KB, `artifact_get` returns it: write it to `/workspace/ao-bot/out/<name>` and SendToUser. Anything else (images, recordings, bigger files): link the session's `url`, where the user opens it.

## Automations
For recurring agent work that should run even when the bot is off (for example "every night, update dependencies in <project>"):
- **Create**: show the user the host, project, name, prompt, agent, five-field cron and IANA timezone. On yes, `automation_create` with exactly those and `confirmed` true. Don't retry on your own.
- **List**: `automation_list`; `automation_runs` shows a schedule's past runs and their sessions.
- **Run once now**: `automation_run`, after a yes.
- **Pause, resume or edit**: show the change, then `automation_update` with `confirmed` true after a yes (`enabled` false pauses). Deleting one isn't possible from here: pause it, or the user deletes it in Orchestrator.

Use a Grok routine instead when the job is to tell the user something (ao-status "Digest", ao-answer waiting check).
