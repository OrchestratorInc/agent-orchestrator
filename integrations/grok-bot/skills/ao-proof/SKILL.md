---
name: ao-proof
description: >-
  Check that a session's PR shows proof of what was asked: read the session's
  original ask, the PR's description, screenshots, recordings and the
  session's files, compare them, ask the agent once for anything missing, and
  tell the user. Use for "check the proof on <session>", "does <PR> show it
  works", and before a merge of a PR users will see.
---
Follow the ao-rules skill. Run it when the user asks, when they say yes to it before a merge (ao-actions "Merge", ao-event `ready_to_merge`), or from a routine they created. Add `--host <host>` to every command.

## 1. The ask
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; python3 - '<host>' '<session id>' <<'PY'
import json,subprocess,sys
H,S=sys.argv[1],sys.argv[2]
def busy():
    a=next((s.get("activity") for s in json.loads(subprocess.run(["ao","session","ls","-a","--host",H,"--json"],capture_output=True,text=True,check=True).stdout)["data"] if s["id"]==S),"")
    if a in ("active","waiting_input","blocked"): sys.exit("SESSION_BUSY "+a)
def hist(o,l): return json.loads(subprocess.run(["ao","session","history",S,"--host",H,"--json","--offset",str(o),"--limit",str(l)],capture_output=True,text=True,check=True).stdout)
for _ in range(3):
    n=hist(0,1).get("total") or 0; turns=[]
    for o in range(0,n,50): turns+=hist(o,min(50,n-o)).get("turns") or []
    busy()
    if (hist(0,1).get("total") or 0)==n: break
else: sys.exit("HISTORY_CHANGING")
turns.reverse()
for i,t in enumerate(turns): print("first ask:" if i==0 else "later ask:", t.get("userRequest") or "")
if turns: print("last reply:", (turns[-1].get("agentResponse") or "")[-1500:])
PY
}; f
```
`SESSION_BUSY`: the session is still on a request, which history lists only once it ends; tell the user and offer to check when it finishes (ao-watch) instead of judging now. `HISTORY_CHANGING`: the session kept finishing turns while it was read; say so and offer to check again in a few minutes. The first ask is what the session was started for. Later asks may change it: the user's own later words win. Write the ask as one to three things a person could check ("the Save button shows a spinner", "`ao foo` prints the host").

## 2. The proof
**PR**: `ao call session.prs --host '<host>' --input '{"sessionId":"<session id>"}'` gives `prs[]` with `url`, `htmlUrl`, `number`, `repo`, `headSha`, `state`. No PR: say so and stop.

**Description**: Orchestrator doesn't return it. For a PR on github.com (`htmlUrl` starts with `https://github.com/`) in a public repo, read it from GitHub; any other host (GitLab, GitHub Enterprise): say you checked without the description:
```sh
curl -fsS "https://api.github.com/repos/<repo>/pulls/<number>" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("body") or "")'
```
Look at the images and videos it links (`user-attachments`, `.png`, `.gif`, `.mp4`, `.mov`) if you can open them. A private repo returns 404: say you checked without the description.

**Files**: `ao artifact ls '<session id>' --host '<host>' --json` gives `artifacts[]` with `path`, `name`, `kind`, `updatedAt`, `shareUrl`. Download a screenshot, recording or report you need to look at with `ao artifact get '<session id>' '<path>' -o /workspace/ao-bot/out/<name> --host '<host>'`.

## 3. Compare
For each thing in the ask: is there proof, and does it show that thing, not just something nearby? A screenshot of the wrong screen, a recording that stops before the asked step, "tests pass" for a change people see, or a claim with nothing behind it: that is a gap. If memory holds the user's own proof rules, use them too. Judge only what you saw; don't guess what a missing file would show.

## 4. Ask once for a gap
For a gap, send the session one message, without `--steer` and without interrupting it. If it is busy, the message waits for its turn:
```sh
f(){ export PATH="/workspace/ao-bot/bin:$PATH"; ao send --host '<host>' --session '<session id>' --message '<message>'; }; f
```
Message: "Your PR <url> has no proof that <thing from the ask>. Please add <what would show it, for example a screenshot of X or a recording of Y> to the PR description." One message names every gap. Keep `<host> <session> <number> <headSha>` in `/workspace/ao-bot/proof-asked` and don't ask again for the same commit: when the PR gets new commits, check again.

## 5. Tell the user
One or two lines: the PR link, then either "proof covers <ask>" with the links you looked at, or "asked <session> for <gap>". Say what you could not open (a private description, a video you can't play).

If the check started from a notification (an event or an ao-status item), mark it read after you told the user: `ao call notification.mark-read --host '<host>' --input '{"id":"<notification id>","status":"read"}'`.
