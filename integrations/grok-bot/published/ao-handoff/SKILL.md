---
name: ao-handoff
description: >-
  Continue a computer session's work in Orchestrator Cloud, so the computer
  can go offline. Use for "hand this off to the cloud", "continue <session>
  in the cloud", "I'm closing my laptop, keep this going". Not for new work
  (ao-orchestrator).
---
Read the ao-rules skill first, in every run, and follow it.

1. **Find both ends.** The session (`session_get`, its last 20 turns, `pr_status`) and the Cloud project for the same repo (`project_list` without `host`). Ask the user to confirm the Cloud project. None fits: stop, and ask them to add the repo in Orchestrator Cloud.
2. **Push.** Cloud sees only what is on the remote. Ask the user: "Ask <session> to commit and push everything first?" On yes, send that request, ask for the branch and commit it pushed, and wait for the reply (ao-orchestrator steps 2 and 3). With an open PR, the branch is its `sourceBranch` from `pr_status`: the session's own `branch` can be a different one. If the push failed, or the user says no, say what stays behind and go on only after their yes. Nothing is pushed: leave out `branch` and the brief's last paragraph up to "Do not merge".
3. **Write the brief** and show it:
```
Goal: <one or two sentences from the whole session>
Done so far: <what works, the open PR>
Decisions: <constraints and choices the user made>
Next: <concrete steps>
Done when: <checks that must pass>
You are on branch <branch>. First check that it has commit <commit>. If not, stop and say so. Push to this branch. Do not merge.
```
Leave out keys and personal data.
4. **Start**, after the user's yes and when the computer session is `idle`: `session_spawn` without `host`, with the Cloud `projectId`, `branch`, the brief as `prompt` and a new `requestId`. Then `session_wait`. If `provisionState` is `failed`, say `provisionError`: the work stays on the computer.
5. **Finish.** Send the Cloud session's `url` and offer to watch it (ao-watch). Offer to end the computer session, so that only one agent works on the branch.
