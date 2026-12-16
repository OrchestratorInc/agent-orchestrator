---
name: ao-tracker
description: >-
  Keep a plan for a project: its goal, milestones, next steps, decisions and
  open questions, updated from what its sessions did. Use for "track
  <project>", "what's next for <project>", "update the plan", "we decided X".
---
Follow the ao-rules skill. It writes only the tracker file on the box, never project files.

The tracker is `/workspace/ao-bot/trackers/<host>-<project>.md` with these sections: Goal, Milestones (checkbox and target date), Todo (now, next, later), Decisions (dated), Open questions, Risks, Links, Log (dated one-liners).

## Create
1. Find the host and project (ao-orchestrator step 1).
2. Ask the project's orchestrator for the goal, the plan and what is in flight (ao-orchestrator "Send" and "The reply"). Read the project's sessions and PRs (ao-status).
3. Nothing states the goal or a date: ask the user.
4. Show the goal and the top 5 next steps. Write the file after the user confirms.

## Update
Read what happened since the last Log line: finished sessions and their last replies, merged and open PRs (ao-status), and decisions the user made in this chat ("we decided X"). Tick milestones, add decisions and open questions, add a Log line. Tell the user what changed and the next 3 steps.

## Suggest
Next steps come from the gap between the goal and the current state. Add bugs from session replies and open questions. Offer to start one: send it to the project's orchestrator (ao-orchestrator).

"What's next for <project>" with no tracker: offer to create one, or ask the orchestrator instead.
