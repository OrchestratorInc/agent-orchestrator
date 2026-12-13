---
name: ao-answer
description: >-
  Find Orchestrator sessions that wait on the user, show each question or
  approval as tap-to-answer options, and send the answer back to that session,
  following ao-rules "Decisions" (default, away mode, standing approvals). Use
  for "what's waiting on me", "answer <session>", "approve it", the AO waiting
  check routine, and away mode.
---
Follow the ao-rules skill. Its "Decisions" section says who may answer. Answers go straight to the worker, not through the orchestrator: the user's pick must arrive exactly as given.

## 1. Find what's waiting
On every host, in parallel:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; H='<host>'
  ao session ls -a --host "$H" --json | python3 -c '
import json,sys,time,datetime
now=time.time()
for s in json.load(sys.stdin)["data"]:
    a=s.get("activity"); t=s.get("lastActivityAt") or ""
    if a in ("waiting_input","blocked"): print("W", s["id"], t, s.get("url") or "-")
    elif a=="idle" and t and now-datetime.datetime.fromisoformat(t.replace("Z","+00:00")).timestamp()<86400: print("I", s["id"], t, "-")' |
  while read -r k id at url; do
    if [ "$k" = W ] && [ "$H" = cloud ]; then
      echo "{\"session\":\"$id\",\"kind\":\"cloud\",\"at\":\"$at\",\"url\":\"$url\"}"
    elif [ "$k" = W ]; then
      python3 -c '
import json,subprocess,sys
host,root,at=sys.argv[1:4]
def call(action,arg):
    r=subprocess.run(["ao","call",action,"--host",host,"--input",json.dumps(arg)],capture_output=True,text=True,stdin=subprocess.DEVNULL)
    return json.loads(r.stdout or "{}") if r.returncode==0 else {}
def asks(sid):
    found=[a for a in call("session.conversation",{"sessionId":sid}).get("activities") or []
           if a.get("activityKind") in ("approval","user_input") and a.get("status")=="pending"]
    if found: return [(sid,a) for a in found]
    # A session also waits while one of its subagents asks: look in those.
    subs=call("session.list",{"kind":"subagent","parentSessionId":sid,"active":True}).get("sessions") or []
    return [x for s in subs if (s.get("activity") or {}).get("state") in ("waiting_input","blocked") for x in asks(s["id"])]
found=asks(root)
for sid,a in found:
    print(json.dumps({"session":sid,"for":root,"kind":a["activityKind"],"requestId":a.get("requestId"),
        "summary":a.get("summary"),"decisions":a.get("decisions") or (a.get("detail") or {}).get("decisions"),"detail":a.get("detail")}))
if not found: print(json.dumps({"session":root,"kind":"reply","at":at}))' "$H" "$id" "$at" 2>/dev/null
    else
      ao session history "$id" --host "$H" --json --limit 1 | python3 -c '
import json,sys,re
t=(json.load(sys.stdin).get("turns") or [{}])[0]; r=(t.get("agentResponse") or "").strip()
if re.search(r"\?[\s*_`)\]]*$", r): print(json.dumps({"session":sys.argv[1],"kind":"reply","at":sys.argv[2],"asked":r[-300:]}))' "$id" "$at" 2>/dev/null
    fi
  done; }; f
```
Each line is one thing waiting. `session` is the session that asks and the one to answer. When it differs from `for`, it is a subagent of `for`, the session that shows as waiting: name both.

| `kind` | What it is |
|---|---|
| `approval` | Permission to run a command or change files. `summary` and `detail.input` say what; `decisions` are the options `[{id, kind, label}]` |
| `user_input` | A question. `detail.message` asks it; `detail.schema.properties` are the fields, with choices in `enum` or `oneOf` |
| `cloud` | A Cloud session waits on an approval or question. Cloud can't show or answer it from here yet: tell the user `cloud/<session>` waits on them, and to answer it in Orchestrator Cloud: link its `url`, or when that is `-`, https://orchestrator.inc |
| `reply` | The agent asked in plain text: a session that waits with no request, or an idle session from the last 24 hours whose last reply ends with a question (`asked` holds its end) |

In the **AO waiting check** routine: keep what you already showed in `/workspace/ao-bot/shown.txt`, one line per item (`<host> <session> <requestId>`, `<host> <session> reply <at>`, or `cloud <session> cloud <at>`), and message only about new items. Send nothing when nothing new is waiting.

## 2. Show it
Per session, one short briefing first: `<host>/<session>` and its name, what it is doing, and what it asks, in one or two sentences. Don't recommend anything. Then:
- `approval`: the command or change verbatim, the risk you judge (ao-rules), and the `decisions` labels exactly as options in one card. Mark a decision whose `kind` is `allow_always` as "changes this agent's permissions for good".
- `user_input`: one card with every question in it, in order. A field with `oneOf` or `enum` is a question: use the `oneOf` titles or `enum` values as its options, exactly. A field whose `_meta._askUserQuestionCustomAnswer.questionId` names another field is that question's "Other" box: show it as a typed-answer option on that question. Any other free-text field is a question with a typed answer. `detail.inputMode` `url` can't be answered from chat: tell the user to open Orchestrator.
- `reply`: the agent's question from its last reply, with options if it gave clear ones, else ask for a typed answer.

## 3. Answer
On the owner host:
- **Approval**: `ao call chat.approval.resolve --host '<host>' --input "$(python3 -c 'import json,sys; print(json.dumps({"sessionId":sys.argv[1],"requestId":sys.argv[2],"decisionId":sys.argv[3]}))' '<id>' '<requestId>' '<decision id>')"`
- **Question**: `content` maps each field name to the pick. For a picked option use its `oneOf` `const` (or the `enum` value), not the title. For a typed "Other" answer, put the text under the "Other" field and leave its question out:
  `ao call chat.input.resolve --host '<host>' --input "$(python3 -c 'import json,sys; print(json.dumps({"sessionId":sys.argv[1],"requestId":sys.argv[2],"action":"accept","content":json.loads(sys.argv[3])}))' '<id>' '<requestId>' '{"<field>":"<pick>"}')"`
  The user says no or skip: `"action":"decline"` and no `content`.
- **reply**: send the answer as a message (ao-rules "Messages to agents"): `ao send --host '<host>' --session '<id>' --message '<answer>'`.

Confirm in one line. An error that says the request is not pending or not found means it was already answered or closed: say so. Then run step 1 for that session again, and deal with anything still open.

## Away mode
When memory says away mode is on and its end time hasn't passed, answer as ao-rules "Decisions" allows instead of showing cards, and log each one. Tell the user afterwards in one line per answer: session, what it asked, what you picked, why. Anything you may not decide: show it as in step 2, and say away mode left it for them.
