---
name: ao-handoff
description: >-
  Move a session's work from a computer to Orchestrator Cloud: read the
  session, write a handoff brief, and after the user's yes start it in the
  matching Cloud project. Use for "hand this off to the cloud", "continue
  <session> in the cloud", "my laptop is going offline, keep this going".
---
Follow the ao-rules skill. Start the Cloud work only after the user confirms the brief.

## 1. Gather
1. Find the session (`<host>/<id>`). Read its last 20 turns (`session_read` with `limit` 20), its PRs (`pr_status`) and its `projectId` and `branch` (`session_get`).
2. Cloud sees only what is committed and pushed, and Orchestrator doesn't show uncommitted edits. Ask the user: "Ask <session> to commit and push all its work first, so Cloud gets it?" and wait for the answer. On yes, ask the session to commit and push all its work and to reply with the commit it pushed, and wait for its reply, as ao-orchestrator "Send" and "The reply" do for an orchestrator. Go on when its reply says the push worked and names the commit. Its reply says the push failed or names no commit: stop, tell the user what the session said, and go on only after they say yes to leaving that work behind. If the user says no to pushing, hand off from what is pushed, or the default branch, and say that uncommitted and unpushed work stays on the computer. Write the brief only after this step, so it names the branch as pushed.
3. Find the Cloud project for the same repo: `project_list` without `host`. Pick the one whose name matches the computer's project, and ask the user to confirm it is the same repo. No name matches, or the user says it isn't the same repo: list the Cloud projects and ask which one uses that repo. None of them: stop and tell the user to add the repo in Orchestrator Cloud first.

## 2. Brief
```
Repo: <owner/name>   Base branch: <the session's pushed branch, or the default branch>   Commit: <the commit the session said it pushed, if any>
Goal: <one or two sentences from the whole session>
Context: <decisions, constraints, files and areas>
Current state: <what is done, the open PR if any>
Task: <with a Commit: "First check that the base branch has that commit; if it doesn't, stop and say so."> <the next concrete steps>
Done when: <checks that must pass>
Deliver: a branch and a PR against <base>. Do not merge.
```
Leave out keys, tokens, personal paths and personal data.

## 3. Start
1. Show the brief and ask "Start this in Orchestrator Cloud?".
2. On yes, `session_spawn` without `host`, with the Cloud `projectId`, the brief as `prompt` and a new `requestId`. An error: relay it and stop; never start the handoff again on your own.
3. `session_wait` on it, again while its `provisionState` is `provisioning`. `failed`: relay `provisionError` and stop; the work stays on the computer.
4. Report `cloud/<session id>` with its `url`. Then tell the computer session's orchestrator, in one line, that the work moved to Cloud, so it doesn't continue in parallel (ao-orchestrator, with `steer` when it is `active`).

Follow the Cloud session like any other: ao-status, ao-watch, ao-answer. Never merge.
