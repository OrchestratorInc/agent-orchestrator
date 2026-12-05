---
name: ao-cleanup
description: >-
  Free the disk space Orchestrator holds for ended sessions: preview which
  ended sessions still keep a workspace, then remove them after the user's
  yes. Use for "clean up old sessions", "free up space", "disk is full".
---
Follow the ao-rules skill. The preview is read-only. Removing needs the user's yes for that list.

Ended sessions keep their workspaces until cleaned. Preview on each host:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao session cleanup --dry-run --host '<host>' --json; }; f
```
Add `--project <id>` for one project. `wouldClean` lists the sessions whose workspaces would go; Orchestrator skips any with uncommitted changes. Empty: say there is nothing to clean.

Show the count per host and project and ask. On yes, run the same command with `--yes` instead of `--dry-run`, and report what was cleaned.

Nothing else is deleted from here: the rest of the computer's disk is the user's to clean on that machine.
