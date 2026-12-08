---
name: ao-learnings
description: >-
  Turn what a session learned into lasting rules in the project's agent
  instructions (AGENTS.md or CLAUDE.md), through the project's orchestrator
  and only after the user's yes to the exact diff. Use for "save what we
  learned", "add this to the agent rules", "remember this for next time".
---
Follow the ao-rules skill. The bot never edits project files itself: the project's orchestrator does, after a yes.

1. Find the session (`<host>/<id>`; none named: the project's orchestrator). Read its last 40 turns: `ao session history <id> --host <host> --json --limit 40`.
2. Keep only durable lessons: commands that work, gotchas, conventions, the user's decisions, mistakes agents repeated. Skip one-off details, keys and personal paths.
3. The project needs a live orchestrator (ao-orchestrator "Find the orchestrator"). None: offer to start one, or show the lessons so the user can add them.
4. Send it the lessons and ask for the exact diff to the project's agent instructions, without applying it (ao-orchestrator "Send", with `--wait`). It knows which file and what the file already says.
5. Show that diff and ask "Add this in a PR?". Only on yes, ask the orchestrator to apply exactly that diff and open a PR. Report the PR link. Never merge.
