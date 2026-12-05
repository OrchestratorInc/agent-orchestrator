---
name: ao-watch
description: >-
  Watch an Orchestrator session and its PRs and message the user when it
  finishes, needs them, stalls, ends, or its checks or review change. Use for
  "ping me when <session> finishes", "watch <session>", "tell me when CI
  passes on <PR>", "let me know when it's done", "keep an eye on it overnight".
---
Follow the ao-rules skill. A watch is a routine you create only when the user asks for one. It reports. Under away mode (ao-rules "Decisions") it may also answer and resume, as ao-event says.

With the event webhook on for that host (ao-setup "Event webhook"), questions, finished turns and stopped agents already reach chat the moment they happen. A watch still adds stalls and PR check changes, and covers hosts without the webhook.

## The check
It prints only what changed since the last run:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; H='<host>'; S='<session id>'; W=/workspace/ao-bot/watch-<name>.json
  ao session ls -a --include-terminated --host "$H" --json | python3 -c '
import json,sys,os,time,datetime
s=next((x for x in json.load(sys.stdin)["data"] if x["id"]==sys.argv[1]), None)
if s is None: print("gone"); sys.exit()
t=s.get("lastActivityAt"); age=time.time()-datetime.datetime.fromisoformat(t.replace("Z","+00:00")).timestamp() if t else 0
a=s.get("activity") or ""
now={"state":"ended" if s.get("isTerminated") else "stalled" if a=="active" and age>1800 else a,
     "prs":sorted("#%s ci=%s review=%s" % (p.get("number"),p.get("ci"),p.get("review")) for p in s.get("prs") or [])}
w=sys.argv[2]; old=json.load(open(w)) if os.path.exists(w) else None; json.dump(now,open(w,"w"))
if old is None: print("first", json.dumps(now))
elif old!=now: print("changed", json.dumps(old), "->", json.dumps(now))' "$S" "$W"; }; f
```
A PR by URL: find the session that owns it (ao-status "Sessions" lists PR numbers per session) and watch that session.

## Start a watch
1. Find the session (`<host>/<id>`) and run the check once now with the same state file. Tell the user the current state in one line.
2. Create a routine every 10 minutes (5 if they say "soon") with the prompt below filled in. Give each watch its own name and state file.
3. Reply in one line: what you watch, how often, and the state now.

A watch runs until the user stops it, unless they gave an end. When the work is done, say so and offer to stop it.

### Routine prompt
```
Watch <host>/<session id> (<name>). Follow ao-rules and ao-watch.
Mode: <report | away until <end>>.
Run ao-watch "The check" for <host>, <session id>, <name>.
- No output, or first: send nothing.
- changed to idle: "<session> finished", two lines from its last reply (ao-status "One session in detail"), offer its files (ao-actions) and to stop this watch. Skip it if an event already reported this finish.
- changed to waiting_input or blocked: run ao-answer for that session.
- changed to stalled: one line with the end of its last reply. Don't interrupt it.
- changed to exited, ended or gone, or a PR's ci or review changed: one line each. ci=failing: offer to ask the session's orchestrator to fix it.
- Host can't be reached: tell the user once, then check quietly until it is back.
```

## Away mode
Before the first check, save the scope and end in memory and confirm in one line what you'll still ask about. Act as ao-rules "Decisions" allows. Keep a short log of what you did and why, and send it when the user is back or the watch ends. Never nudge a stalled session more than twice: keep the count in memory ("watch <name>: nudges = n").

## Stop
"Stop watching <x>": delete that routine and its state file. "Stop all watches": list them first, then delete after a yes.
