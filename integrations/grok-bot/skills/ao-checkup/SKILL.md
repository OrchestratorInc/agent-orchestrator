---
name: ao-checkup
description: >-
  Health check of Orchestrator on every machine: stuck or stale sessions,
  sessions that failed to start, coding agents that aren't installed or
  signed in, and how much memory sessions use. Use for "health", "checkup",
  "is Orchestrator ok", "why is it slow", or the weekly health check routine.
---
Follow the ao-rules skill. Read-only. Run on every host, in parallel.

## 1. Sessions
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; H='<host>'
  ao session ls -a --host "$H" --json | python3 -c '
import json,sys,time,datetime
now=time.time(); hrs=lambda t: (now-datetime.datetime.fromisoformat(t.replace("Z","+00:00")).timestamp())/3600 if t else 0
c={"stuck":[],"waiting_1d":[],"exited":0,"failed_setup":[],"turn_error":[]}
for s in json.load(sys.stdin)["data"]:
    a=s.get("activity"); h=hrs(s.get("lastActivityAt"))
    if a=="active" and h>1: c["stuck"].append(s["id"])
    if a in ("waiting_input","blocked") and h>24: c["waiting_1d"].append(s["id"])
    if a=="exited": c["exited"]+=1
    if s.get("provisionState")=="failed": c["failed_setup"].append(s["id"])
    if s.get("lastTurnError"): c["turn_error"].append(s["id"])
print(json.dumps(c))'
  ao session top -a --host "$H" --json | python3 -c '
import json,sys; d=json.load(sys.stdin); print("sessions use %.1f GB" % ((d.get("meta") or {}).get("totalRssBytes",0)/1e9))
for s in (d.get("data") or [])[:3]: print("top", json.dumps(s)[:200])'; }; f
```

## 2. Coding agents
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao call agent.readiness --host '<host>' | python3 -c '
import json,sys
for a in json.load(sys.stdin).get("agents") or []:
    i=(a.get("installation") or {}).get("state"); u=(a.get("authentication") or {}).get("state")
    if i=="installed" and u=="unauthorized": print(a["id"], "not signed in:", (a.get("authentication") or {}).get("reason",""))'; }; f
```
It lists installed agents that need a sign-in. Mention one only if the user's sessions use it.

## 3. Report
One line per host: stuck sessions (`active` with no activity for over an hour), questions waiting over a day, sessions whose setup failed, sessions whose last turn failed, agents not signed in, and session memory with the biggest one.

Suggest fixes, apply none: a stuck session can be looked at (ao-status) or interrupted (ao-actions); a failed setup is read with `ao session get <id> --host <host> --json` (`provisionError`); a sign-in is fixed in Orchestrator on that machine; old ended sessions can be cleaned up (ao-cleanup). Disk, memory and CPU of the computer itself aren't visible from here: the user checks them on the machine.

## Weekly health check
Only when the user asks for it: Mondays at 9:30, runs this and sends a message only when something needs attention.
