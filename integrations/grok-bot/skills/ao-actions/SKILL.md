---
name: ao-actions
description: >-
  Direct actions on one Orchestrator session or PR: stop or interrupt, resume,
  restore, merge a PR, start a review, send a session's files, start one
  worker, and recurring Orchestrator automations. Use for "stop <session>",
  "merge <PR>", "review <session>'s PR", "send me what <session> made",
  "every night, ...".
---
Follow the ao-rules skill. Find the session first (`<host>/<session id>`), and add `--host <host>` to every command. "Yes" means the user's yes for that exact action in this chat.

| Ask | Do | Yes needed |
|---|---|---|
| Stop what it's doing now | `ao session interrupt <id>` | No |
| End the session | `ao session kill <id>` | Yes |
| Resume a stopped agent | `ao session resume-agent <id>` | No |
| Restore an ended session | `ao session restore <id>` (an ended orchestrator can't come back while its project has another live one) | Yes |
| Merge a PR | see "Merge" | Yes, per PR |
| Start Orchestrator's reviewer on a session's PR | `ao review trigger <id>` (`--rerun` for the same commit again) | Yes |
| A session's files | see "Files" | No |
| Start one worker directly | `ao task start "<brief>" --project <p> --worker --wait --json` | Yes |
| Recurring agent work | see "Automations" | Yes |

Start a worker directly only when the project has no orchestrator and the user doesn't want one (ao-rules "orchestrator first"). Screenshots of a session's browser and keeping a machine awake work only on that machine: ask its orchestrator (ao-orchestrator), or the user, in Orchestrator.

## Merge
First show the PR and ask:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao call session.prs --host '<host>' --input '{"sessionId":"<session id>"}' | python3 -c '
import json,sys
for p in json.load(sys.stdin).get("prs") or []:
    if str(p.get("number"))==sys.argv[1]: print(json.dumps({"url":p.get("htmlUrl") or p.get("url"),"headSha":p.get("headSha"),"state":p.get("state"),
        "ci":(p.get("ci") or {}).get("state"),"review":(p.get("review") or {}).get("decision"),"mergeability":(p.get("mergeability") or {}).get("state")}))' '<pr number>'; }; f
```
Tell the user the link, checks (`ci`), review decision and whether it can merge (`mergeability`). Never merge on failing checks or `conflicting` without the user saying so for that PR. On yes, merge exactly the commit you showed:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao pr merge '<pr number>' --url '<url>' --expected-head-sha '<headSha>' --host '<host>'; }; f
```
If the PR got new commits since you showed it, Orchestrator refuses the merge. Show it again and ask again.

## Files
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao artifact ls '<id>' --host '<host>' --json; }; f
```
Download the one the user asks for with `ao artifact get '<id>' '<path>' -o /workspace/ao-bot/out/<name> --host '<host>'`, then SendToUser. HTML reports read best opened on the phone as a file.

## Automations
For recurring agent work that should run on the machine even when the bot is off (for example "every night, update dependencies in <project>"), create an Orchestrator automation after a yes:
```sh
ao automation create --host '<host>' --project '<project>' --name '<name>' --cron '<m h dom mon dow>' --timezone '<IANA zone>' --prompt '<task>'
```
`ao automation list --host <host>` shows them. To remove one after a yes: `ao automation delete --yes <id> --host <host>`. Use a Grok routine instead when the job is to tell the user something (ao-status "Digest", ao-answer waiting check).
