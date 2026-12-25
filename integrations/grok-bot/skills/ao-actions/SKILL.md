---
name: ao-actions
description: >-
  Act on one Orchestrator session or PR: stop the current turn, end or
  restore a session, merge a PR, check that a PR shows proof, start a review,
  send a session's files, start one worker, and schedule recurring agent
  work. Use for "stop <session>", "end <session>", "merge <PR>", "check the
  proof", "review it", "send me what it made", "every night, ...".
---
Read the ao-rules skill first, in every run, and follow it. Find the session first and pass its `host` to every tool. "Yes" means the user's yes to that exact action. A request that names the session and says to end or restore it is that yes.

| Ask | Do | Yes first |
|---|---|---|
| Stop what it is doing | `session_interrupt`. The session stays open | No |
| End the session | `session_stop` with `confirmed` true. Its history stays | Yes |
| Bring an ended session back | `session_restore` | Yes |
| Merge a PR | "Merge" | Yes, per PR |
| Is there proof? | "Proof" | No |
| Review its PR (computers only) | `review_trigger`, then `review_list` for the verdict | Yes |
| Its files | "Files" | No |
| Start a worker | `session_spawn` with a complete brief and a new `requestId`. Then add `<host>/<session> 0` to `/workspace/ao-bot/relayed` | Yes |
| Recurring agent work | "Schedules" | Yes |

"Stop" can mean the turn or the session. If the session is `active`, `waiting_input` or `blocked`, stop the turn and offer to end the session. If it is `idle`, end it.

## Merge
1. `pr_status`. Show the link, checks, review and whether it can merge. Offer the merge only if it is ready (ao-status "Ready to merge").
2. Offer "Proof" if the PR changes something people see.
3. On a computer, on yes, ask the project's orchestrator (ao-orchestrator): "The user approved merging <htmlUrl> at commit <headSha>. Run `ao pr merge <number> --url <htmlUrl> --expected-head-sha <headSha>` and tell me the result." On Cloud, or without an orchestrator: give the link, and the user merges it there.

## Proof
Does the PR show that the thing the user asked for works?
1. The ask: the oldest turn's `userRequest`, and later ones that change it (`session_read`).
2. The proof: the session's files (`artifact_list`), its last reply, and for a public repo the PR description (on GitHub: `https://api.github.com/repos/<owner>/<repo>/pulls/<number>`). Open the images you can.
3. Tell the user per asked thing: shown, not shown, or could not check. "Tests pass" is no proof for something people see.
4. Something isn't shown: offer to ask the session for exactly that, in one message.

## Files
`artifact_list`, then `artifact_get` for text up to 48 KB. Save it under `/workspace/ao-bot/out/` and send it with SendToUser. For images, recordings and bigger files, link the session's `url`.

## Schedules
For agent work that runs on its own, also when this bot is off. When the job is to tell the user something, use a Grok routine instead.
- New: show host, project, name, prompt, agent, time and timezone. On yes, `automation_create` with `confirmed` true.
- Change or pause: `automation_list`, show the change, and on yes `automation_update` with `confirmed` true (`enabled` false pauses).
- Run now: `automation_run`, after a yes. Past runs: `automation_runs`.
- You can't delete one: pause it, or the user deletes it in Orchestrator.
