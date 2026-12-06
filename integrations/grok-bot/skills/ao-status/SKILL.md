---
name: ao-status
description: >-
  What Orchestrator is doing on every host: which sessions are running,
  waiting on the user, idle or exited, which PRs are ready to merge or got a
  review, and a daily digest. Read-only. Use for "status", "what's running",
  "what's waiting on me", "what's ready to merge", "anything stuck", and the
  AO daily digest routine.
---
Follow the ao-rules skill. Read-only in Orchestrator: it never marks anything read there. It keeps its own seen list in `/workspace/ao-bot/` on the box. Run on every host in the **AO hosts** note, in parallel. If memory has no **AO hosts** note, run ao-setup first.

## 1. Sessions
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao session ls -a --host '<host>' --json | python3 -c '
import json,sys
for s in json.load(sys.stdin)["data"]:
    print("\t".join([s["id"], s.get("role") or "", s.get("activity") or "", str(len(s.get("prs") or [])), (s.get("displayName") or "")[:60]]))'; }; f
```
Columns: id, role (`orchestrator` or `worker`), activity, PR count, name. Say `active` as running, `waiting_input` and `blocked` as waiting on you, `idle` as idle, `exited` as stopped (it can be resumed with ao-actions).

For what's waiting on the user, run ao-answer "Find what's waiting". Group by host, then by project.

Keep the reply short enough for a phone, at most 6 lines: first what needs the user, then what's running, then one line per host with counts (for example "Pro: 25 idle, 9 exited"). Name a session only when it needs the user or is running. Leave out idle orchestrators, PR numbers and exited sessions unless asked. Report what you saw; don't guess why.

## 2. PRs and reviews
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; H='<host>'
  ao call notification.list --host "$H" --input '{"status":"unresolved"}' | python3 -c '
import json,sys
for n in json.load(sys.stdin)["notifications"]:
    if n.get("type")=="ready_to_merge": print("\t".join(["ready_to_merge", n.get("sessionId",""), n.get("prUrl",""), (n.get("title") or "")[:80]]))'
  SEEN="/workspace/ao-bot/seen-$H"; touch "$SEEN"
  ao call notification.list --host "$H" --input '{"status":"unread"}' | python3 -c '
import json,sys
seen=set(open(sys.argv[1]).read().split()); new=[]
for n in json.load(sys.stdin)["notifications"]:
    if n.get("type") in ("review_completed","review_changes_requested","pr_merged","pr_closed_unmerged") and not n.get("resolvedAt") and n.get("id") not in seen:
        new.append(n["id"]); print("\t".join([n["type"], n.get("sessionId",""), n.get("prUrl",""), (n.get("title") or "")[:80]]))
open(sys.argv[1],"a").writelines(i+"\n" for i in new)' "$SEEN"
  tail -n 500 "$SEEN" > "$SEEN.tmp" && mv "$SEEN.tmp" "$SEEN"; }; f
```
- `ready_to_merge` comes from the unresolved list, so a PR merged or changed since drops off. For "what's ready to merge", list these with the PR link, and offer the merge (ao-actions; needs the user's yes per PR). Offer ao-proof first when the PR changes what users see.
- `review_completed`, `review_changes_requested`, `pr_merged`, `pr_closed_unmerged` are news, reported once each. For "show all news", run it without the seen list.
- Never use `needs_input` notifications for what is waiting: they can outlive the wait. Section 1 and ao-answer are the source.

## 3. One session in detail
For "what is <session> doing": find it (ask which host if the id is on two), then read its last turn:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao session history '<id>' --host '<host>' --json --limit 1 | python3 -c '
import json,sys
t=(json.load(sys.stdin).get("turns") or [{}])[0]
print("asked:", (t.get("userRequest") or "")[:500]); print("replied:", (t.get("agentResponse") or "")[-1500:])'; }; f
```
Summarise in two or three lines. For "catch me up on <project>", ask the project's orchestrator instead (ao-orchestrator).

## Digest
The **AO daily digest** routine runs this skill. Per host: what finished since the last digest (idle sessions with `lastActivityAt` since then), what's waiting on the user, what's ready to merge, and anything that stopped unexpectedly. Skip quiet projects. Send nothing if nothing happened and nothing is waiting. Keep the time of this digest in `/workspace/ao-bot/last-digest-<host>` and read it next time.
