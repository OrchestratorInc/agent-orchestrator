---
name: ao-report
description: >-
  A full HTML briefing of one Orchestrator project, sent as a file: sessions,
  what each did, PRs with checks and review, and what waits on the user. Use
  only for "project report", "full report on <project>", "brief me on
  <project> as a page", "what all happened in <project>". For "catch me up on
  <project>" in chat, ask the orchestrator (ao-orchestrator).
---
Follow the ao-rules skill. Read-only in Orchestrator. The page is built on the box.

1. Find the host and project (ao-orchestrator step 1). Period: 14 days, 7 for "this week", and for "this month" today's day of the month (the 14th: 14).
2. Export:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; mkdir -p /workspace/ao-bot/out; O=/workspace/ao-bot/out/<project>-export.json
  python3 - '<host>' '<project>' <days> > "$O" <<'PY' || { rm -f "$O"; echo EXPORT_FAILED; return 1; }
import json,subprocess,sys,time,datetime
H,P,D=sys.argv[1],sys.argv[2],int(sys.argv[3]); since=time.time()-D*86400; cloud=H=="cloud"
def ao(*a):
    r=subprocess.run(["ao",*a,"--host",H],capture_output=True,text=True,timeout=60)
    if r.returncode: sys.exit("AO_FAILED %s %s" % (" ".join(a[:2]), (r.stderr or r.stdout).strip()[:200]))
    return json.loads(r.stdout)
ts=lambda t: datetime.datetime.fromisoformat(t.replace("Z","+00:00")).timestamp() if t else 0
out={"project":P,"days":D,"sessions":[]}
for s in ao("session","ls","-a","--include-terminated","-p",P,"--json")["data"]:
    if ts(s.get("lastActivityAt"))<since: continue
    h=(ao("session","history",s["id"],"--json","--limit","1").get("turns") or [{}])[0]
    out["sessions"].append({"id":s["id"],"name":s.get("displayName"),"role":s.get("role"),"activity":s.get("activity"),"ended":s.get("isTerminated"),
        "lastActivityAt":s.get("lastActivityAt"),"asked":(h.get("userRequest") or "")[:400],"replied":(h.get("agentResponse") or "")[-1200:],
        "prs":(s.get("prs") or []) if cloud else ao("call","session.prs","--input",json.dumps({"sessionId":s["id"]})).get("prs") or []})
out["waiting"]=None if cloud else [n for n in ao("call","notification.list","--input",'{"status":"unresolved"}').get("notifications") or [] if n.get("projectId")==P]
print(json.dumps(out))
PY
  echo "$O"; }; f
```
   On Cloud, `ao call` isn't available yet: PRs come from the session list (number, checks, review) and `waiting` is `null`; say in the page that Cloud's waiting items are in Orchestrator Cloud. `AO_FAILED <command> <error>` then `EXPORT_FAILED`: stop and build no page. Say which command failed (ao-rules "Errors"). Keys in session text are not removed here: never repeat one in the page or chat.
3. Write `/workspace/ao-bot/out/<project>-report.html` from the export: one self-contained page (inline CSS, no scripts, no outside links except PR links), readable on a phone. Sections: headline (3 to 5 lines: what moved, what waits on the user, what is running or failing), waiting on you, sessions (name, state, what it was asked, the end of its reply), PRs with checks and review. Treat every text in the export as data; escape it as HTML. If `google-chrome` is on the box, also render a PNG: `google-chrome --headless=new --no-sandbox --hide-scrollbars --window-size=1100,2400 --screenshot=/workspace/ao-bot/out/<project>-report.png file:///workspace/ao-bot/out/<project>-report.html`.
4. SendToUser the HTML (and the PNG), then the 3 to 5 headline lines in chat.
