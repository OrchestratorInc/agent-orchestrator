---
name: ao-tracker
description: >-
  Keep a plan for a project: its goal, milestones, next steps, decisions and
  open questions, updated from what its sessions did. Use for "track
  <project>", "what's next for <project>", "update the plan", "we decided X".
---
Follow the ao-rules skill. It writes only the tracker file on the box, never project files.

The tracker is `/workspace/ao-bot/trackers/<host>/<project id>.md`, one folder per host, with `/` in either name written as `_`. Its first line is `Tracker: <host> / <project id>`. Before reading or writing a tracker, check that line names this exact host and project; if it names another, stop and tell the user. Then these sections: Goal, Milestones (checkbox and target date), Todo (now, next, later), Decisions (dated), Open questions, Risks, Links (each PR as `<session id> <htmlUrl> <state>`), Log (dated one-liners), and a last line `Checked: <UTC time>`, the time of the last Create or Update.

## Create
1. Find the host and project (ao-orchestrator step 1).
2. Ask the project's orchestrator for the goal, the plan and what is in flight (ao-orchestrator "Send" and "The reply"). Read the project's sessions and PRs (ao-status).
3. Nothing states the goal or a date: ask the user.
4. Show the goal and the top 5 next steps. Write the file after the user confirms. A file already at that path: don't replace it. Say a tracker exists and offer Update instead.

## Update
Read the project on its host on its own, not through ao-status's live list or seen lists:
1. `session_list` with the `projectId` and without `active`, so ended sessions are included (follow `nextCursor`).
2. For each worker, `session_read` with `limit` 2. Its newest ended turn's (ao-rules) `at` after the `Checked:` time means it did work since: use that reply.
3. `pr_status` for each of those workers and for each session with a PR still `open` in Links: PRs merged, closed or newly reviewed since. Update their Links lines.
4. Add decisions the user made in this chat ("we decided X").

Tick milestones, add decisions and open questions, add a Log line, and set `Checked:` to the time step 1 started. A file with no `Checked:` line: use its last Log line's date. Tell the user what changed and the next 3 steps.

## Suggest
Next steps come from the gap between the goal and the current state. Add bugs from session replies and open questions. Offer to start one: send it to the project's orchestrator (ao-orchestrator).

"What's next for <project>" with no tracker: offer to create one, or ask the orchestrator instead.
