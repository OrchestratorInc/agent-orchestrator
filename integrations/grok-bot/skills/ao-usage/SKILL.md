---
name: ao-usage
description: >-
  Orchestrator's token usage and estimated cost per coding-agent login, by day
  and model, plus how full each login's usage limits are. Only when the user
  asks: "usage", "costs", "what did I spend", "how many tokens", "how close am
  I to my limit", or the weekly usage routine. Never in digests or unprompted
  reports.
---
Follow the ao-rules skill. Read-only. Run on every host, in parallel.

## Tokens and cost
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; H='<host>'
  ao call account.list --host "$H" > /workspace/ao-bot/out/accounts-$H.json
  ao call account.usage --host "$H" --input '{"days":<days>}' | python3 -c '
import json,sys
names={a["id"]:"%s %s" % (a.get("provider",""), a.get("plan") or a.get("name") or a.get("kind","")) for a in json.load(open(sys.argv[1])).get("accounts") or []}
d=json.load(sys.stdin)
for u in d.get("usage") or []:
    print("login", names.get(u["accountId"], u["accountId"]), "tokens=%d" % (u.get("inputTokens",0)+u.get("outputTokens",0)), "$%.2f" % (u.get("costNanos",0)/1e9))
    for m in sorted(u.get("models") or [], key=lambda m:-m.get("costNanos",0))[:3]: print("  model", m["model"], m.get("tokens"), "$%.2f" % (m.get("costNanos",0)/1e9))
    for x in u.get("daily") or []: print("  day", x["day"], x.get("tokens"), "$%.2f" % (x.get("costNanos",0)/1e9))' /workspace/ao-bot/out/accounts-$H.json; }; f
```
`<days>` defaults to 7 (at most 90). Per host and combined: tokens and cost per login, the top models, and by day. Every figure is an estimate at Orchestrator's prices: a subscription isn't billed per token.

## Limits
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao call account.list --host '<host>' | python3 -c '
import json,sys
for a in json.load(sys.stdin).get("accounts") or []:
    for w in (a.get("limits") or {}).get("windows") or []:
        print(a.get("provider"), a.get("plan") or a.get("kind"), w.get("label"), "%d%%" % w.get("usedPercent",0), "resets", w.get("resetsAt") or "?")
    if a.get("problem"): print(a.get("provider"), a.get("plan") or a.get("kind"), "problem:", a["problem"])'; }; f
```
One line per login and window: how full it is and when it resets, in the user's timezone. Name a login by provider and plan, never by email. Warn at 80% or more.

## Weekly usage routine
Only when the user asks for it: Mondays at 9:00, runs "Tokens and cost" for 7 days and "Limits", in at most 6 lines.
